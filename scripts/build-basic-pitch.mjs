// Rebuild the vendored audio-to-MIDI worker (studio/vendor/basic-pitch).
//   npm i --no-save @spotify/basic-pitch@1.0.1 && node scripts/build-basic-pitch.mjs
// The studio ships the result, so the app itself has no TensorFlow dependency. Only the parts of
// TensorFlow.js the model needs are bundled (core, graph-model loader, WebGL and CPU backends).
import {build} from 'esbuild';
import {copyFile,readFile,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import path from 'node:path';
const base=process.argv[2]?path.resolve(process.argv[2]):process.cwd(),require=createRequire(path.join(base,'package.json')),nm=path.join(base,'node_modules');
const pkg=path.join(nm,'@spotify/basic-pitch'),out='studio/vendor/basic-pitch';
const shim=`export * from '@tensorflow/tfjs-core';import '@tensorflow/tfjs-core/dist/public/chained_ops/register_all_chained_ops';import '@tensorflow/tfjs-backend-webgl';import '@tensorflow/tfjs-backend-cpu';export {loadGraphModel} from '@tensorflow/tfjs-converter';`;
await build({entryPoints:['scripts/basic-pitch-worker.src.js'],bundle:true,minify:true,format:'iife',platform:'browser',target:'es2020',outfile:out+'/worker.js',legalComments:'none',nodePaths:[nm],
 define:{'process.env.NODE_ENV':'"production"'},
 plugins:[{name:'tf-shim',setup(b){
  b.onResolve({filter:/^@tensorflow\/tfjs$/},()=>({path:'tf',namespace:'shim'}));b.onLoad({filter:/.*/,namespace:'shim'},()=>({contents:shim,resolveDir:nm}));
  b.onResolve({filter:/^(fs|util|crypto|path|os|string_decoder|worker_threads|perf_hooks|node-fetch|seedrandom)$/},a=>a.path==='seedrandom'?undefined:{path:a.path,namespace:'empty'});b.onLoad({filter:/.*/,namespace:'empty'},()=>({contents:'module.exports={}'}));
 }}]});
for(const f of ['model.json','group1-shard1of1.bin'])await copyFile(path.join(pkg,'model',f),path.join(out,f));
await copyFile(path.join(pkg,'LICENSE'),path.join(out,'LICENSE'));
const version=p=>readFile(path.join(nm,p,'package.json'),'utf8').then(s=>JSON.parse(s).version);
await writeFile(out+'/NOTICE',`Audio-to-MIDI for SonicWave Studio.
Basic Pitch ${await version('@spotify/basic-pitch')} (code and model), Copyright 2022 Spotify AB, Apache License 2.0 (see LICENSE). https://github.com/spotify/basic-pitch-ts
TensorFlow.js ${await version('@tensorflow/tfjs-core')}, Copyright Google LLC, Apache License 2.0. https://github.com/tensorflow/tfjs
Bundled and minified by scripts/build-basic-pitch.mjs. The model files are unmodified.
`);
