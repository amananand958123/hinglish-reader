// Run: node test.js
const assert = require('node:assert');
const { parseSegments, validate, normalize, batches } = require('./lib.js');

const src = 'Click <0>here</0> to <1>reset</1> your password. See <2/> at https://x.com/a.';
const url = ' https://x.com/a';
assert.equal(validate(src, 'Password <1>reset</1> karne ke liye <0>yahan</0> click karein. <2/> dekhein:' + url), null);
assert.equal(validate(src, 'Password reset karne ke liye <0>yahan</0> click karein. <2/>' + url), 'markers changed');
assert.equal(validate(src, '<1>reset <0>yahan</1></0> <2/>' + url), 'markers misnested');
assert.equal(validate(src, '<0>yahan</0> <1>reset</1> <2/> https://x.com/b'), 'changed: https://x.com/a');
assert.equal(validate(src, 'पासवर्ड <0>x</0><1>y</1><2/>' + url), 'devanagari');
assert.equal(validate(src, '<0></0><1></1><2/>'), 'empty');
assert.equal(validate('Costs Rs 1,499', 'Iski keemat Rs 1499 hai'), 'changed: 1,499');
assert.equal(validate('Use <0/> to read the file.', 'Use <0/> to read the file.'), 'untranslated');
assert.equal(validate('Sign in', 'Sign in'), null); // short labels may stay English

assert.deepEqual(parseSegments('a <0>b <1/>c</0> d'), [
  { text: 'a ', owner: 'root' },
  { text: 'b ', owner: '0' },
  { text: 'c', owner: '0' },
  { text: ' d', owner: 'root' },
]);

assert.equal(normalize('Nahin, yeh nhi chalega'), 'Nahi, yeh nahi chalega');
assert.equal(normalize('Adhik jaankari ke liye nirdesh padhein, prati minute'), 'Zyada jaankari ke liye instructions padhein, per minute');
assert.equal(normalize('Pratik aur adhikari'), 'Pratik aur adhikari'); // whole words only

const sizes = [...batches([{ text: 'a'.repeat(2000) }, { text: 'b'.repeat(2000) }, { text: 'c'.repeat(500) }])].map((b) => b.length);
assert.deepEqual(sizes, [1, 2]);
console.log('ok');
