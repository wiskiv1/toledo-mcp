// Quick checks for htmlToText. Run after `npm run build`: node scripts/test-html.mjs
import assert from 'node:assert/strict';
process.env.MCP_AUTH_TOKENS ??= 'test:' + 'x'.repeat(32); // config needs a token to load
const { htmlToText } = await import('../dist/toledo/blackboard.js');

const cases = [
  ['<p>Hello&nbsp;<b>world</b></p><p>Bye</p>', 'Hello world\nBye'],
  ['<ul><li>a</li><li>b</li></ul>', '- a\n- b'],
  ['<a href="https://x.be/y">site</a>', 'site (https://x.be/y)'],
  ['<a href="https://x.be/y">https://x.be/y</a>', 'https://x.be/y'],
  [
    '<a href="https://ultra.edu.kuleuven.cloud/bbcswebdav/pid-1/xid-2_1?sig=abc" data-bbfile="{&quot;linkName&quot;:&quot;slides.pdf&quot;,&quot;mimeType&quot;:&quot;application/pdf&quot;}"></a>',
    '[file: slides.pdf | file_ref: xid-2_1]',
  ],
  ['<a href="https://ultra.edu.kuleuven.cloud/bbcswebdav/pid-1/xid-2_1">Lecture 1.pdf</a>', '[file: Lecture 1.pdf | file_ref: xid-2_1]'],
  ['<a href="https://ultra.edu.kuleuven.cloud/bbcswebdav/pid-1/xid-2_1"></a>', '[file: unnamed | file_ref: xid-2_1]'],
  ['<img src="https://ultra.edu.kuleuven.cloud/bbcswebdav/pid-1/x.png" alt="diagram">', '[image: diagram]'],
  ['A &amp;lt; B &#233; &#x41;', 'A &lt; B é A'],
  ['<a href="https://p.cygnus.cc.kuleuven.be/bbcswebdav/pid-1/xid-3_3">manual</a>', '[manual: legacy link to the old Toledo, no longer available]'],
];

for (const [html, expected] of cases) assert.equal(htmlToText(html), expected, html);
console.log(`htmlToText: ${cases.length} cases passed`);
