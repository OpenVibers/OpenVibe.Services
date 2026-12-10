'use strict';
// A starter's line wraps instead of losing its end (12-09, UI note #414: "webhook-consumer · topics and signed webhooks"
// was 319 px in a 300 px box, cut by an ellipsis).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'services.css'), 'utf8');
assert.match(css, /#quick-start \.ovk-row-sub, #quick-start \.ovk-row-sub > span \{ white-space: normal; overflow: visible; text-overflow: clip; \}/);
console.log('starter-sub-wraps: a starter line wraps: passed');
