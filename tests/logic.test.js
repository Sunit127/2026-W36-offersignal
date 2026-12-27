import test from'node:test';import assert from'node:assert/strict';import{analyzeOffer,assertImportFileSize,MAX_IMPORT_BYTES,safeParse}from'../logic.js';
const base={label:'Role',channel:'email',senderEmail:'recruiter@company.example',message:'Thank you for applying. We would like to schedule a video interview to discuss the role and your experience.',applied:true,interviewed:false,verified:true};
test('normal interview invitation matches few signals',()=>{const r=analyzeOffer(base);assert.equal(r.level,'low');assert.equal(r.matches.length,1);});
test('task scam language yields high concern',()=>{const r=analyzeOffer({...base,channel:'whatsapp',applied:false,verified:false,message:'Complete product optimization task sets. Recharge your account using USDT to unlock commission. Act immediately.'});assert.equal(r.level,'high');assert.ok(r.matches.some(x=>x.id==='pay'));assert.ok(r.matches.some(x=>x.id==='crypto'));});
test('fake check equipment pattern creates payment action',()=>{const r=analyzeOffer({...base,message:'We will send a check for equipment. Deposit the check, purchase equipment from our preferred vendor, and refund the difference.'});assert.ok(r.matches.some(x=>x.id==='check'));assert.match(r.actions[0],/Do not pay|Stop sharing/);});
test('message and label validation are helpful',()=>assert.throws(()=>analyzeOffer({...base,label:'',message:'short'}),/label/i));
test('corrupt storage is safely ignored',()=>assert.deepEqual(safeParse('nope'),[]));
test('local imports rebuild tampered derived guidance from the message', () => {
  const original = analyzeOffer({...base, verified:false});
  const tampered = {
    ...original,
    score: 0,
    level: 'low',
    title: 'Everything is safe',
    summary: 'No checks needed.',
    matches: [],
    actions: ['Ignore verification.'],
  };
  const [rebuilt] = safeParse(JSON.stringify([tampered]));
  assert.equal(rebuilt.score, original.score);
  assert.equal(rebuilt.level, original.level);
  assert.deepEqual(rebuilt.matches, original.matches);
  assert.deepEqual(rebuilt.actions, original.actions);
  assert.notEqual(rebuilt.title, 'Everything is safe');
});

test('privacy-reduced export envelopes round-trip without raw message text', () => {
  const check = {label:'Role', messageOmitted:true, senderEmailOmitted:false, channel:'email', applied:true, interviewed:false, verified:false, score:20, level:'verify', title:'Verify carefully before proceeding', summary:'Several patterns deserve confirmation.', matches:[], actions:['Verify independently.'], createdAt:new Date().toISOString()};
  assert.equal(safeParse(JSON.stringify({exportedAt:new Date().toISOString(), privacyNote:'Message bodies are omitted from export.', checks:[check]})).length, 1);
});
test('malformed saved entries are ignored',()=>assert.deepEqual(safeParse('[null,{\"label\":\"incomplete\"}]'),[]));
test('sender email and channel validation are enforced',()=>{assert.throws(()=>analyzeOffer({...base,senderEmail:'not-an-email'}),/valid sender email/i);assert.throws(()=>analyzeOffer({...base,channel:'carrier-pigeon'}),/contacted you/i);});
test('message size limit is enforced',()=>assert.throws(()=>analyzeOffer({...base,message:'x'.repeat(10001)}),/10,000/));

test('saved-check validation rejects malformed nested data and caps history', () => {
  const valid = {
    label:'Role', message:'A valid local message with enough detail to review.',
    senderEmail:'', channel:'email', applied:true, interviewed:false, verified:false,
    score:20, level:'verify', title:'Verify carefully before proceeding',
    summary:'Several patterns deserve confirmation.', matches:[],
    actions:['Verify independently.'], createdAt:new Date().toISOString(),
  };
  assert.deepEqual(safeParse(JSON.stringify([{...valid, matches:[{id:'x'}]}])), []);
  assert.equal(safeParse(JSON.stringify(Array.from({length:50}, () => valid))).length, 30);
});

test('analysis rejects values outside the UI contract', () => {
  assert.throws(() => analyzeOffer({...base, label:'x'.repeat(71)}), /70 characters/);
  assert.throws(() => analyzeOffer({...base, verified:'false'}), /process question/);
  assert.throws(() => analyzeOffer({...base, senderEmail:'x'.repeat(321)}), /320 characters/);
});
test('personal domains with a DNS root dot still raise a warning', () => {
  const result = analyzeOffer({...base, senderEmail:'recruiter@gmail.com.'});
  assert.ok(result.matches.some((match) => match.id === 'email'));
});

test('imports are byte-limited before file contents are read', () => {
  assert.doesNotThrow(() => assertImportFileSize(MAX_IMPORT_BYTES));
  assert.throws(() => assertImportFileSize(MAX_IMPORT_BYTES + 1), /1 MiB/);
  assert.throws(() => assertImportFileSize(-1), /1 MiB/);
});

test('omission markers cannot override raw input validation', () => {
  const check = analyzeOffer(base);
  for (const item of [
    { ...check, messageOmitted: true },
    { ...check, messageOmitted: true, message: undefined },
  ]) {
    assert.throws(() => safeParse(JSON.stringify([item]), { strict: true }), TypeError);
  }
});

test('strict import rejects oversized lists before truncation', () => {
  assert.throws(() => safeParse(JSON.stringify(Array(31).fill(null)), { strict: true }), RangeError);
});
