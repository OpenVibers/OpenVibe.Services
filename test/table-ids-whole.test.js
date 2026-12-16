'use strict';
// An identifier in a docs table's first column stays whole on a wide screen (12-16, Codex's UI note #1327: at 1280 px
// /docs/events gave Event type 150 px and broke 261 names mid-word, agent.step.starte|d, beside 684 px of Consumed by).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'services.css'), 'utf8');
assert.match(css, /@media \(min-width: 900px\) \{ \.table-wrap td:first-child code \{ overflow-wrap: normal; word-break: normal; \} \}/, 'whole on a wide screen');
assert.match(css, /\ncode \{ overflow-wrap: anywhere; \}/, 'a phone still breaks a long name rather than the page');
console.log('table-ids-whole: a table\'s identifiers stay whole on a wide screen');
