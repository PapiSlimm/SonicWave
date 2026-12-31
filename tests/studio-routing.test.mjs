import {test} from 'node:test';
import assert from 'node:assert/strict';
import {validateRouting,wouldCreateCycle,panGains,MASTER,MAX_BUSES,MAX_BUS_DEPTH} from '../studio/routing.js';

test('valid graph yields leaves-first order ending at master',()=>{
 const {order,depth}=validateRouting([{id:'drums'},{id:'kick',targetBusId:'drums'},{id:'snare',targetBusId:'drums'},{id:'verb'}],[{id:'t1',busId:'kick'}]);
 assert.equal(order.at(-1),MASTER);assert.ok(order.indexOf('kick')<order.indexOf('drums'));assert.ok(order.indexOf('snare')<order.indexOf('drums'));assert.equal(depth,2);
});
test('cycles are rejected: self, two-bus, long ring',()=>{
 assert.throws(()=>validateRouting([{id:'a',targetBusId:'a'}]),/itself/);
 assert.throws(()=>validateRouting([{id:'a',targetBusId:'b'},{id:'b',targetBusId:'a'}]),/cycle/);
 assert.throws(()=>validateRouting(['a','b','c','d'].map((id,i,all)=>({id,targetBusId:all[(i+1)%4]}))),/cycle/);
});
test('wouldCreateCycle pre-flights a patch without mutating',()=>{
 const buses=[{id:'a',targetBusId:'b'},{id:'b'},{id:'c',targetBusId:'a'}];const snapshot=JSON.stringify(buses);
 assert.equal(wouldCreateCycle(buses,'b','c'),true);assert.equal(wouldCreateCycle(buses,'b',MASTER),false);assert.equal(wouldCreateCycle(buses,'c','b'),false);
 assert.equal(JSON.stringify(buses),snapshot);
});
test('hostile input: bad ids, duplicates, unknown targets, oversize, depth bomb',()=>{
 assert.throws(()=>validateRouting([{id:'master'}]),/Invalid bus id/);
 assert.throws(()=>validateRouting([{id:'__proto__x y'}]),/Invalid bus id/);
 assert.throws(()=>validateRouting([{id:'a'},{id:'a'}]),/Duplicate/);
 assert.throws(()=>validateRouting([{id:'a',targetBusId:'ghost'}]),/Unknown bus target/);
 assert.throws(()=>validateRouting([{id:'a'}],[{id:'t',busId:'ghost'}]),/unknown bus/);
 assert.throws(()=>validateRouting(Array.from({length:MAX_BUSES+1},(_,i)=>({id:'b'+i}))),/Too many/);
 const chain=Array.from({length:MAX_BUS_DEPTH+1},(_,i)=>({id:'b'+i,targetBusId:i<MAX_BUS_DEPTH?'b'+(i+1):undefined}));
 assert.throws(()=>validateRouting(chain),/too deep/);
 assert.throws(()=>validateRouting(null),/Too many/);
 assert.deepEqual(validateRouting([]),{order:[MASTER],depth:0});
});
test('pan laws: balance matches the live engine/render, constant-power is equal-power',()=>{
 assert.deepEqual(panGains(0),{left:1,right:1});assert.deepEqual(panGains(-1),{left:1,right:0});assert.deepEqual(panGains(.5),{left:.5,right:1});
 for(const p of [-1,-.3,0,.7,1]){const g=panGains(p,'constant-power');assert.ok(Math.abs(g.left**2+g.right**2-1)<1e-12);}
 assert.ok(Math.abs(panGains(0,'constant-power').left-Math.SQRT1_2)<1e-12);
 assert.deepEqual(panGains(NaN),{left:1,right:1});assert.deepEqual(panGains(99),panGains(1));
});
