'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const u = () => crypto.randomUUID();

async function denied(client, query, args, description) {
  await client.query('SAVEPOINT stage3c_should_deny');
  let code = null;
  try { await client.query(query,args); }
  catch(error) { code = error.code; }
  await client.query('ROLLBACK TO SAVEPOINT stage3c_should_deny');
  await client.query('RELEASE SAVEPOINT stage3c_should_deny');
  assert.equal(code,'23514',description+': expected fail-closed 23514, got '+code);
}

async function checks(c) {
  const defined=await c.query(`SELECT tgname FROM pg_trigger
    WHERE tgrelid IN ('public.stories'::regclass,'public.posts'::regclass,
    'public.reels'::regclass,'public.normal_profiles'::regclass,
    'public.basubasa_media_cleanup_queue'::regclass)
      AND NOT tgisinternal`);
  const names=new Set(defined.rows.map(x=>x.tgname));
  for (const n of [
    'basubasa_story_media_ownership_guard_v1',
    'basubasa_story_exclusive_post_v1', 'basubasa_story_exclusive_avatar_v1',
    'basubasa_story_exclusive_reel_v1','basubasa_story_cleanup_queue_guard_v1'
  ]) assert(names.has(n),'Missing trigger '+n);

  // Exercises the real PostgreSQL triggers without contacting R2 or invoking
  // any API. All fixture rows are rolled back before the DDL is committed.
  await c.query('SAVEPOINT stage3c_fixture');
  try {
    const user=await c.query(`INSERT INTO public.accounts(account_type,email,password_hash)
       VALUES ('normal',$1,'stage3c-disposable-fixture') RETURNING id`,[u()+'@basubasa.invalid']);
    const owner=user.rows[0].id;
    await c.query(`INSERT INTO public.normal_profiles(account_id,username,display_name)
       VALUES($1,$2,'Stage3C audit')`,[owner,'stage3c_'+crypto.randomBytes(7).toString('hex')]);
    async function asset() {
      const id=u();
      await c.query(`INSERT INTO public.media_assets(id,owner_account_id,storage_provider,object_key,
        media_type,purpose,mime_type,size_bytes,width,height,status)
        VALUES ($1,$2,'r2',$3,'image','post','image/webp',10240,300,300,'ready')`,
        [id,owner,'posts/images/'+id+'.webp']);
      return id;
    }
    const mediaId=await asset();
    const story=(await c.query(`INSERT INTO public.stories(account_id,media_id)
        VALUES($1,$2) RETURNING id`,[owner,mediaId])).rows[0].id;
    await denied(c,`INSERT INTO public.posts(id,account_id,content,media_id)
      VALUES(gen_random_uuid(),$1,'Cannot reuse Story image',$2)`,[owner,mediaId],'Post reuse');
    await denied(c,`UPDATE public.normal_profiles SET avatar_media_id=$1
      WHERE account_id=$2`,[mediaId,owner],'Avatar reuse');
    const queue=await c.query(`INSERT INTO public.basubasa_media_cleanup_queue(media_id,eligible_at)
      VALUES($1,now()-interval '1 day') RETURNING media_id`,[mediaId]);
    assert.equal(queue.rowCount,1);
    await denied(c,`UPDATE public.basubasa_media_cleanup_queue
       SET state='tombstoned' WHERE media_id=$1`,[mediaId],'Active Story cleanup');
    // After 24h, a retained Highlight must still block physical cleanup.
    await c.query(`UPDATE public.stories SET created_at=now()-interval '3 days',
      expires_at=now()-interval '2 days' WHERE id=$1`,[story]);
    const highlight=(await c.query(`INSERT INTO public.story_highlights(account_id,title)
      VALUES($1,'Keep Story') RETURNING id`,[owner])).rows[0].id;
    await c.query(`INSERT INTO public.story_highlight_items(highlight_id,story_id,position)
      VALUES($1,$2,0)`,[highlight,story]);
    await denied(c,`UPDATE public.basubasa_media_cleanup_queue
      SET state='tombstoned' WHERE media_id=$1`,[mediaId],'Highlight retention');
    await c.query(`DELETE FROM public.story_highlight_items WHERE highlight_id=$1`,[highlight]);
    const allowed=await c.query(`UPDATE public.basubasa_media_cleanup_queue
      SET state='tombstoned' WHERE media_id=$1 RETURNING media_id`,[mediaId]);
    assert.equal(allowed.rowCount,1,'Expired unhighlighted story should no longer hold media');

    const tombstoned=await asset();
    await c.query(`INSERT INTO public.basubasa_media_cleanup_queue(media_id,state,eligible_at)
      VALUES($1,'tombstoned',now())`,[tombstoned]);
    await denied(c,`INSERT INTO public.stories(account_id,media_id)
      VALUES($1,$2)`,[owner,tombstoned],'Tombstoned media reuse');
    const postMedia=await asset();
    await c.query(`INSERT INTO public.posts(id,account_id,content,media_id)
      VALUES(gen_random_uuid(),$1,'Already a post',$2)`,[owner,postMedia]);
    await denied(c,`INSERT INTO public.stories(account_id,media_id)
      VALUES($1,$2)`,[owner,postMedia],'Existing Post into Story');
    const view=await c.query(`SELECT active_story,highlighted,expired
      FROM public.basubasa_story_retention_audit_v1 WHERE story_id=$1`,[story]);
    assert.equal(view.rows[0].expired,true);
    assert.equal(view.rows[0].highlighted,false);
    console.log('STAGE3C STORY MEDIA EXCLUSIVITY + RETENTION QUEUE: VERIFIED');
  } finally {
    await c.query('ROLLBACK TO SAVEPOINT stage3c_fixture');
    await c.query('RELEASE SAVEPOINT stage3c_fixture');
  }
}
module.exports={checks};
