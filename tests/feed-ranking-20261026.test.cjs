'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {feedOrder,rankFeedPage}=require('../backend/services/feedRanking');
test('ranking is bounded, deterministic, nonmutating and deduplicated without aggregate engagement amplification',()=>{
 const rows=[{id:'a',account_id:'one',likes:999999},{id:'b',account_id:'one',is_followed:true},
  {id:'c',account_id:'two'},{id:'d',account_id:'three',is_followed:true,my_reaction:'dislike'}];
 const before=JSON.stringify(rows),ranked=rankFeedPage([...rows,rows[0]]);
 assert.deepEqual(ranked.map(x=>x.id),['b','c','a','d']);assert.equal(JSON.stringify(rows),before);
 assert.deepEqual(rankFeedPage(rows),ranked);assert.throws(()=>rankFeedPage(Array(51).fill(rows[0])));
});
test('sparse/anonymous pages need no behavioral history; request ranking mode is strictly allowlisted',()=>{
 assert.deepEqual(rankFeedPage([]),[]);assert.deepEqual(rankFeedPage([{id:'a'}]),[{id:'a'}]);
 assert.equal(feedOrder(undefined),'recent');assert.equal(feedOrder('recommended'),'recommended');
 for(const value of [null,[],{},'score',''])assert.throws(()=>feedOrder(value));
});
