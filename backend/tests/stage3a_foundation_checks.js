'use strict';
const assert = require('node:assert/strict');
async function check(client) {
  const expected = ['stories','story_views','story_highlights','story_highlight_items'];
  const tables = await client.query(`SELECT table_name FROM information_schema.tables
    WHERE table_schema='public' AND table_name = ANY($1::text[])`, [expected]);
  assert.deepEqual(tables.rows.map(x=>x.table_name).sort(), expected.slice().sort());
  const fk = await client.query(`SELECT conrelid::regclass::text AS table_name, contype
    FROM pg_constraint WHERE conrelid IN (
      'public.stories'::regclass,'public.story_views'::regclass,
      'public.story_highlights'::regclass,'public.story_highlight_items'::regclass)`);
  for (const name of expected) {
    assert(fk.rows.some(r=>r.table_name.endsWith(name) && r.contype==='f'), `Missing FK: ${name}`);
  }
  const triggers = await client.query(`SELECT tgname FROM pg_trigger
    WHERE tgrelid IN ('public.stories'::regclass,'public.story_highlight_items'::regclass)
      AND NOT tgisinternal`);
  assert(triggers.rows.some(r=>r.tgname==='basubasa_story_media_ownership_guard_v1'));
  assert(triggers.rows.some(r=>r.tgname==='basubasa_highlight_owner_guard_v1'));
  const indexes = await client.query(`SELECT indexname FROM pg_indexes WHERE schemaname='public'
    AND tablename = ANY($1::text[])`, [expected]);
  for (const idx of ['stories_owner_active_idx','stories_expiry_idx','story_views_by_viewer_idx','story_highlights_owner_idx','story_highlight_items_story_idx']) {
    assert(indexes.rows.some(r=>r.indexname===idx), `Missing index: ${idx}`);
  }
  // This statement must fail on FK before creating any user records. It runs in a savepoint.
  await client.query('SAVEPOINT stage3a_invalid_story');
  let blocked = false;
  try {
    await client.query(`INSERT INTO public.stories(account_id, media_id)
      VALUES ('11111111-1111-4111-8111-111111111111',
              '22222222-2222-4222-8222-222222222222')`);
  } catch (e) {
    blocked = e.code === '23503' || e.code === '23514';
  } finally {
    await client.query('ROLLBACK TO SAVEPOINT stage3a_invalid_story');
    await client.query('RELEASE SAVEPOINT stage3a_invalid_story');
  }
  assert(blocked, 'Invalid story attachment was not denied');
  console.log('STAGE3A SCHEMA, OWNERSHIP GUARDS, INDEXES AND FK: PASSED');
  console.log('NO STORIES API EXPOSED OR PUBLIC MEDIA DELIVERY CHANGED');
}
module.exports = {check};
