import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LineCounter, isAlias, isMap, isScalar, isSeq, parse, parseDocument, visit } from 'yaml';

const root = path.dirname(fileURLToPath(import.meta.url));
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

const actionFiles = fs.readdirSync(root, { withFileTypes: true })
    .filter(d => d.isDirectory() && fs.existsSync(path.join(root, d.name, 'action.yml')))
    .map(d => `${d.name}/action.yml`);

// A block scalar's range starts at its | or > header, whose YAML comment is not
// part of the script. Escapes in a double-quoted scalar ($, an escaped line
// break) can produce a ${{ that is not in the source text, so it is decoded one
// line at a time and each expression is reported on the line where it ends.
function expressionLines(source, run, lineCounter) {
    let [start, end] = run.range;
    if (run.type === 'BLOCK_LITERAL' || run.type === 'BLOCK_FOLDED') {
        const headerEnd = source.indexOf('\n', start);
        start = headerEnd === -1 || headerEnd >= end ? end : headerEnd + 1;
    }
    const raw = source.slice(start, end);
    const count = text => text.split('${{').length - 1;
    const countThrough = run.type === 'QUOTE_DOUBLE'
        ? i => count(i === raw.length ? run.value : parse(`${raw.slice(0, i)}"`))
        : i => count(raw.slice(0, i));

    const lines = [];
    let seen = 0;
    for (const lineEnd of [...raw.matchAll(/\n/g)].map(m => m.index + 1).concat(raw.length)) {
        const total = countThrough(lineEnd);
        if (total > seen) lines.push(lineCounter.linePos(start + lineEnd - 1).line);
        seen = total;
    }
    if (seen !== count(run.value)) throw new Error('could not locate every ${{ in a run: value');
    return lines;
}

// One entry per runs.steps[*].run, holding the lines where it contains ${{.
function expressionLinesPerRunStep(source) {
    const lineCounter = new LineCounter();
    const doc = parseDocument(source, { lineCounter });
    if (doc.errors.length > 0) throw new Error(doc.errors.map(e => e.message).join('\n'));
    visit(doc, (_, node) => {
        if (isAlias(node) || node?.anchor) throw new Error('anchors and aliases are not allowed');
    });

    const steps = doc.getIn(['runs', 'steps'], true);
    if (steps === undefined) return [];
    if (!isSeq(steps)) throw new Error('runs.steps is not a sequence');

    return steps.items.map(step => {
        if (!isMap(step)) throw new Error('a step is not a mapping');
        return step.get('run', true);
    }).filter(run => run !== undefined).map(run => {
        if (!isScalar(run) || typeof run.value !== 'string') throw new Error('a step run: is not a string');
        return expressionLines(source, run, lineCounter);
    });
}

const expressionsIn = (file, source) =>
    expressionLinesPerRunStep(source).flat().map(line => `${file}:${line}`);

describe('action run: scripts', () => {
    it('finds the composite actions', () => {
        expect(actionFiles).toContain('deploy-prism/action.yml');
    });

    it('scans every run: step in deploy-prism', () => {
        expect(expressionLinesPerRunStep(read('deploy-prism/action.yml')).length).toBeGreaterThanOrEqual(5);
    });

    it('contain no ${{ }} expressions; inputs go through env:', () => {
        expect(actionFiles.flatMap(f => expressionsIn(f, read(f)))).toEqual([]);
    });

    it('flags expressions in every spelling of a step run: value', () => {
        const fixture = [
            'runs:',
            '  using: composite',
            '  steps:',
            '    - shell: bash',
            '      run: |',
            '        set -e',
            '',
            '        echo "${{ inputs.x }}"',
            '    - run: echo "${{ inputs.x }}"',
            "    - 'run': echo \"${{ inputs.x }}\"",
            '    - run : echo "${{ inputs.x }}"',
            "    - { shell: bash, run: 'echo ${{ inputs.x }}' }",
            '    - run: "echo \\u0024{{ inputs.x }}"',
        ].join('\n');
        expect(expressionsIn('fixture.yml', fixture)).toEqual(
            [8, 9, 10, 11, 12, 13].map(line => `fixture.yml:${line}`)
        );
    });

    it('reports literal and escaped expressions in one script on their own lines', () => {
        const fixture = [
            'runs:',
            '  steps:',
            '    - run: "echo ${{ inputs.x }}',
            '        \\u0024{{ inputs.y }} $\\',
            '        {{ inputs.z }}"',
        ].join('\n');
        expect(expressionLinesPerRunStep(fixture)).toEqual([[3, 4, 5]]);
    });

    it('ignores the YAML comment on a block scalar header', () => {
        const fixture = [
            'runs:',
            '  steps:',
            '    - run: | # Pass ${{ inputs.x }} through env',
            '        echo "$X"',
            '    - run: >- # ${{ inputs.x }}',
            '        echo "${{ inputs.y }}"',
        ].join('\n');
        expect(expressionLinesPerRunStep(fixture)).toEqual([[], [6]]);
    });

    it.each(['false', '42', '~', '[echo]'])('rejects a non-string run: %s', value => {
        expect(() => expressionLinesPerRunStep(`runs:\n  steps:\n    - run: ${value}`))
            .toThrow(/not a string/);
    });

    it('rejects anchors and aliases', () => {
        expect(() => expressionLinesPerRunStep('runs:\n  steps:\n    - run: *missing'))
            .toThrow(/anchors and aliases/);
        expect(() => expressionLinesPerRunStep('x: &s echo\nruns:\n  steps:\n    - run: *s'))
            .toThrow(/anchors and aliases/);
    });

    it('ignores keys named run outside a step', () => {
        const fixture = [
            'runs:',
            '  using: composite',
            '  steps:',
            '    - shell: bash',
            '      env:',
            '        run: ${{ inputs.x }}',
            '      run: echo "${run}"',
            '    - uses: actions/checkout@v4',
            '      with:',
            '        run: ${{ inputs.x }}',
        ].join('\n');
        expect(expressionLinesPerRunStep(fixture)).toEqual([[]]);
    });

    it('rejects a file that does not parse cleanly', () => {
        expect(() => expressionLinesPerRunStep('runs:\n  steps:\n    - run: a\n      run: b')).toThrow();
    });
});
