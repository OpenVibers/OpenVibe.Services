'use strict';
// The playground's media upload is a plain form: data-ov-upload lets Shared (4.419.0 navbar loads ov-upload.js for it)
// show the meter, retry, follow the redirect and keep the file on a refusal (plan 10b, 12-12).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'http', 'portal.js'), 'utf8');
assert.match(src, /<form method="post" action="\$\{base\}\/playground\/media" enctype="multipart\/form-data" class="stack" data-ov-upload>/, 'the media form asks for the shared upload');
console.log('playground-upload-meter: the media form is marked for Shared ov-upload');
