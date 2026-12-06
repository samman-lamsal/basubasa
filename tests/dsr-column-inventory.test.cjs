'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {declarations}=require('../tools/dsr-column-inventory.cjs');
test('balanced types, quoted commas and checks do not invent columns',()=>{
 const d=declarations("CREATE TABLE public.sample (id uuid, amount numeric(12,2), note text DEFAULT 'x,y', CONSTRAINT check_a CHECK (amount IN (1,2))); ");
 assert.deepEqual(d.map(c=>c.name),['id','amount','note']);assert.match(d[1].declaration,/numeric\(12,2\)/);
});
test('multicolumn ALTER additions retain provenance',()=>{
 const d=declarations('ALTER TABLE public.sample ADD COLUMN IF NOT EXISTS owner_account_id uuid REFERENCES public.accounts(id), ADD COLUMN expires_at timestamptz;');
 assert.deepEqual(d.map(c=>c.name),['owner_account_id','expires_at']);assert.equal(d[0].kind,'add');
});
test('conditional declarations retained instead of pretending migration executed',()=>{
 const d=declarations("DO $$ BEGIN IF false THEN ALTER TABLE public.sample ADD COLUMN private_note text; END IF; END $$;");
 assert.equal(d[0].name,'private_note');assert.equal(d[0].kind,'add');
});
test('comments do not create source columns',()=>assert.equal(declarations('-- CREATE TABLE fake (id uuid);\nCREATE TABLE real (id uuid);').length,1));
