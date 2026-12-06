import { describe, expect, it } from 'vitest';
import * as root from '../src/index.js';
import * as browser from '../src/browser.js';
import {
  ActivityProgressArtifact,
  Artifact,
  DocumentPreviewArtifact,
  MultiSelectInteraction,
  ReplyInteraction,
  ScenarioChartArtifact,
  TableArtifact,
  TextInteraction,
} from '../src/artifacts.js';
import {
  assertInertHtml,
  escapeHtml,
  htmlActions,
  htmlDocument,
  htmlList,
  htmlMetric,
  htmlScenarioChart,
  htmlSection,
  htmlTable,
  HTML_PREVIEW_MAX_ACTIONS,
  HTML_PREVIEW_MAX_BYTES,
  HTML_PREVIEW_MAX_DEPTH,
  HTML_PREVIEW_MAX_NODES,
} from '../src/html-preview.js';

describe('Artifact HTML projections', () => {
  it('keeps generic fallback content semantic, escaped, and outside the publication envelope', () => {
    const artifact = new Artifact({ finding: '<script>alert("x")</script>', value: 0 }, { title: 'Exact title' });
    const before = artifact.toJSON();
    const preview = artifact.htmlPreview();

    expect(preview).toBe(assertInertHtml(preview));
    expect(preview).toContain('&lt;script&gt;');
    expect(preview).toContain('&lt;/script&gt;');
    expect(preview).not.toContain('<script>');
    expect(preview).not.toContain('<h1>');
    expect(preview).not.toContain('Exact title'); // App chrome owns the card title.
    expect(artifact.toJSON()).toEqual(before);
    expect(Object.keys(before)).toEqual(['v', 'title', 'data']);
  });

  it('lets a third-party subclass override its projection without changing publication', () => {
    class ThirdPartyPreview extends Artifact {
      htmlPreview(): string {
        return htmlDocument({ body: htmlSection({ title: 'Custom', body: htmlMetric({ label: 'Answer', value: 42 }) }) });
      }
    }
    const artifact = new ThirdPartyPreview({ type: 'third-party.example', value: 42 });
    expect(artifact.htmlPreview()).toContain('class="artifact-metric"');
    expect(artifact.htmlPreview()).toContain('<strong>42</strong>');
    expect(artifact.toJSON()).toEqual({ v: 1, data: { type: 'third-party.example', value: 42 } });
  });

  it('projects tables, progress, and literal documents through shared helpers', () => {
    const table = new TableArtifact({
      columns: [{ key: 'name', label: 'Name' }, { key: 'value', label: 'Value' }],
      rows: [{ name: '<Alpha>', value: 0 }],
    }, { title: 'Table title' });
    expect(table.htmlPreview()).toContain('<caption>Table title</caption>');
    expect(table.htmlPreview()).toContain('<td>&lt;Alpha&gt;</td><td>0</td>');

    const progress = new ActivityProgressArtifact({ steps: [
      { label: 'Inspect', state: 'complete' },
      { label: 'Report', state: 'active', detail: 'Writing' },
    ] });
    expect(progress.htmlPreview()).toContain('<ol><li>Inspect — complete</li><li>Report — active · Writing</li></ol>');

    const document = new DocumentPreviewArtifact({ name: 'Plan', content: '# Literal\n<script>not markup</script>' });
    expect(document.htmlPreview()).toContain('# Literal\n&lt;script&gt;not markup&lt;/script&gt;');
  });

  it('renders clustered positive and negative bars with nonzero geometry and literal labels', () => {
    const chart = new ScenarioChartArtifact({
      scenarios: [
        { id: 'base', label: 'Base', points: [{ x: 'Jan', y: 8 }, { x: 'Feb', y: -4 }] },
        { id: 'upside', label: 'Upside', points: [{ x: 'Jan', y: 12 }, { x: 'Feb', y: 4 }] },
      ],
      xLabel: 'Month', yLabel: 'Runway', assumptions: ['Synthetic only'], caveat: 'Not a prediction',
    });
    const preview = chart.htmlPreview();
    expect(preview).toContain('artifact-series-0');
    expect(preview).toContain('artifact-series-1');
    expect(preview).toContain('Runway by Month · Not a prediction');
    expect(preview).toContain('Base: Feb, -4');
    const heights = [...preview.matchAll(/<rect[^>]+ height="([0-9.]+)"/g)].map(match => Number(match[1]));
    expect(heights).toHaveLength(4);
    expect(heights.every(height => height > 10)).toBe(true);
    expect(new Set(heights).size).toBeGreaterThan(1);
  });
});

describe('semantic HTML helpers', () => {
  it('composes sections, metrics, tables, lists, and standalone document headings', () => {
    const body = htmlSection({ title: 'Metrics', className: 'metrics', body:
      htmlMetric({ label: 'Revenue', value: 12, detail: 'USD' }) +
      htmlList(['<one>', 'two']) +
      htmlTable({ columns: [{ key: 'a', label: 'A' }], rows: [{ a: false }] }),
    });
    const preview = htmlDocument({ title: 'Standalone export', subtitle: 'Offline', body });
    expect(assertInertHtml(preview)).toBe(preview);
    expect(preview).toContain('<h1>Standalone export</h1><p>Offline</p>');
    expect(preview).toContain('<li>&lt;one&gt;</li>');
    expect(preview).toContain('<td>false</td>');
  });

  it('accepts semantic inline SVG without resources or presentation CSS', () => {
    const preview = '<figure><svg viewBox="0 0 100 100" role="img" aria-label="Dot"><circle cx="50" cy="50" r="20" class="artifact-dot" /></svg><figcaption>Literal</figcaption></figure>';
    expect(assertInertHtml(preview)).toBe(preview);
  });

  it('escapes every dynamic value, including attribute values', () => {
    expect(escapeHtml('<&"\'>')).toBe('&lt;&amp;&quot;&#39;&gt;');
    const preview = htmlActions(new ReplyInteraction([{ id: 'id"/&', label: '<Yes>' }]));
    expect(preview).toContain('data-option-id="id&quot;/&amp;"');
    expect(preview).toContain('&lt;Yes&gt;');
    expect(assertInertHtml(preview)).toBe(preview);
  });

  it('creates only the four fixed actions from the exact interaction shapes', () => {
    const reply = htmlActions(new ReplyInteraction([{ id: 'yes', label: 'Yes' }]), 'Not now');
    expect(reply).toContain('data-action="reply" data-option-id="yes"');
    expect(reply).toContain('data-action="dismiss">Not now</button>');

    const multi = htmlActions(new MultiSelectInteraction([
      { id: 'one', label: 'One' }, { id: 'two', label: 'Two' },
    ]));
    expect(multi).toContain('type="checkbox" data-option-id="one"');
    expect(multi).toContain('type="checkbox" data-option-id="two"');
    expect(multi).toContain('data-action="multi-select">Submit selection</button>');

    const text = htmlActions(new TextInteraction({ label: 'Anything else?', placeholder: 'Note', maxLength: 120 }));
    expect(text).toContain('data-text-input placeholder="Note" maxlength="120"');
    expect(text).toContain('data-action="text">Send note</button>');
    expect(text).not.toContain('<form');
  });

  it('exposes the same helpers from root and browser entries', () => {
    for (const name of ['assertInertHtml', 'htmlActions', 'htmlDocument', 'htmlScenarioChart'] as const) {
      expect(root[name]).toBe(browser[name]);
      expect(root[name]).toBeTypeOf('function');
    }
    expect(root.Artifact.prototype.htmlPreview).toBe(browser.Artifact.prototype.htmlPreview);
  });
});

describe('inert HTML validation', () => {
  it.each([
    '<script>alert(1)</script>',
    '<SCRIPT SRC="https://evil.test/x.js"></SCRIPT>',
    '<iframe srcdoc="&lt;script&gt;alert(1)&lt;/script&gt;"></iframe>',
    '<object data="https://evil.test"></object>',
    '<embed src="https://evil.test">',
    '<link rel="stylesheet" href="https://evil.test/x.css">',
    '<meta http-equiv="refresh" content="0;url=https://evil.test">',
    '<style>body{display:none}</style>',
    '<form action="https://evil.test"><button type="submit">Go</button></form>',
    '<a href="https://user:pass@evil.test">Credential URL</a>',
    '<svg><a xlink:href="https://evil.test"><text>Go</text></a></svg>',
    '<svg><image href="https://evil.test/x.png" /></svg>',
    '<svg><use href="https://evil.test/x.svg#x" /></svg>',
    '<svg><foreignObject><div>HTML</div></foreignObject></svg>',
  ])('rejects active, external, form, and navigation markup: %s', preview => {
    expect(() => assertInertHtml(preview)).toThrow(TypeError);
  });

  it.each([
    '<button type="button" data-action="reply" data-option-id="yes" onclick="alert(1)">Yes</button>',
    '<button type="button" data-action="reply" data-option-id="yes" ONCLICK="alert(1)">Yes</button>',
    '<div style="background:url(https://evil.test)">Bad</div>',
    '<div nonce="stolen">Bad</div>',
    '<input type="text" data-text-input formaction="https://evil.test">',
    '<input type="text" data-text-input form="other">',
    '<button type="submit" data-action="reply" data-option-id="yes">Yes</button>',
    '<button type="button" data-action="navigate">Go</button>',
    '<button type="button" data-action="reply">Missing option</button>',
    '<button type="button" data-action="dismiss" data-option-id="yes">Dismiss</button>',
    '<div data-action="reply" data-option-id="yes">Not a button</div>',
    '<input type="hidden" value="secret">',
    '<input type="checkbox">',
    '<input type="text">',
    '<textarea></textarea>',
    '<textarea data-text-input></textarea><input type="text" data-text-input>',
  ])('rejects event, CSS, malformed action, and control markup: %s', preview => {
    expect(() => assertInertHtml(preview)).toThrow(TypeError);
  });

  it.each([
    '<div><span>Unbalanced</div>',
    '<div>Unclosed',
    '</div>',
    '<div class="unterminated>Text</div>',
    '<div class=unquoted>Text</div>',
    '<div class="one"class="two">Duplicate</div>',
    '<div class="one" class="two">Duplicate</div>',
    '<!-- comment -->',
    '<!doctype html>',
    '<?xml version="1.0"?>',
    '<div/>',
    '<br></br>',
    '<div>1 < 2</div>',
    '<div>\0</div>',
    '<div>\ud800</div>',
    '<div id="bad id">Bad</div>',
    '<svg viewBox="0 0 0 100"><path d="M0 0 L1 1" /></svg>',
    '<svg><path d="M0 0 url(https://evil.test)" /></svg>',
    '<svg><circle cx="Infinity" cy="0" r="1" /></svg>',
  ])('rejects malformed or browser-ambiguous markup: %s', preview => {
    expect(() => assertInertHtml(preview)).toThrow(TypeError);
  });

  it('enforces byte size, nesting depth, node count, and action bounds', () => {
    const atDepth = '<div>'.repeat(HTML_PREVIEW_MAX_DEPTH) + 'ok' + '</div>'.repeat(HTML_PREVIEW_MAX_DEPTH);
    expect(assertInertHtml(atDepth)).toBe(atDepth);
    const tooDeep = '<div>'.repeat(HTML_PREVIEW_MAX_DEPTH + 1) + 'bad' + '</div>'.repeat(HTML_PREVIEW_MAX_DEPTH + 1);
    expect(() => assertInertHtml(tooDeep)).toThrow(/depth/);

    expect(() => assertInertHtml('é'.repeat(HTML_PREVIEW_MAX_BYTES))).toThrow(/256 KiB/);
    expect(() => assertInertHtml('<br>'.repeat(HTML_PREVIEW_MAX_NODES + 1))).toThrow(/too many elements/);
    const tooManyActions = Array.from({ length: HTML_PREVIEW_MAX_ACTIONS + 1 }, () =>
      '<button type="button" data-action="dismiss">Dismiss</button>').join('');
    expect(() => assertInertHtml(tooManyActions)).toThrow(/too many actions/);
  });

  it('rejects empty charts, duplicate scenarios, and non-finite values', () => {
    expect(() => htmlScenarioChart({ scenarios: [], xLabel: 'X', yLabel: 'Y' })).toThrow(TypeError);
    expect(() => htmlScenarioChart({ scenarios: [
      { id: 'same', label: 'One', points: [{ x: 'A', y: 1 }] },
      { id: 'same', label: 'Two', points: [{ x: 'A', y: 2 }] },
    ], xLabel: 'X', yLabel: 'Y' })).toThrow(TypeError);
    expect(() => htmlScenarioChart({ scenarios: [
      { id: 'bad', label: 'Bad', points: [{ x: 'A', y: Number.NaN }] },
    ], xLabel: 'X', yLabel: 'Y' })).toThrow(TypeError);
  });
});
