'use strict';
const assert=require('assert'); const fs=require('fs');
const css=fs.readFileSync(__dirname+'/../public/css/services.css','utf8');
assert.match(css, /\.ovs-input:focus-visible[^}]*outline: 2px solid/s);
console.log('menu-input-focus-css: ok');
