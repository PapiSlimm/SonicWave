// Fails when a live key appears anywhere in the git history. Prints places only, never the value.
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';
const RULES=[
 ['Stripe live key',/\b[sr]k_live_[A-Za-z0-9]{16,}/],['Stripe webhook secret',/\bwhsec_[A-Za-z0-9+/]{24,}/],
 ['AWS key',/\bAKIA(?!IOSFODNN7EXAMPLE)[0-9A-Z]{16}\b/],['Google key',/\bAIza[0-9A-Za-z_-]{35}/],
 ['Private key',/-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/],['GitHub token',/\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/],
 ['AI provider key',/\bsk-(?:ant|proj|api)[A-Za-z0-9_-]{20,}/],['Hosted database address',/\b(?:postgres(?:ql)?|rediss?):\/\/[^:\s/]*:[^@\s]{8,}@[^\s/]*\.(?:render|amazonaws|upstash|neon)\.[a-z]+/],
];
export const findSecret=line=>RULES.find(([,re])=>re.test(line))?.[0]??null;
if(import.meta.url===pathToFileURL(process.argv[1]??'').href){
 const git=spawn('git',['log','--all','-p','--no-color','--no-ext-diff','--format=commit %h'],{stdio:['ignore','pipe','inherit']});
 const exit=new Promise(r=>git.on('close',r));let commit='',file='',lines=0;const hits=new Set();
 for await(const l of createInterface({input:git.stdout})){
  if(l.startsWith('commit '))commit=l.slice(7);else if(l.startsWith('+++ '))file=l.slice(6);
  else if(l[0]==='+'){lines++;const hit=findSecret(l);if(hit)hits.add(`${hit}: ${file} (commit ${commit})`);}
 }
 if(await exit!==0||!lines){console.error('The history could not be read');process.exit(2);}
 if(hits.size){console.error([...hits].join('\n')+'\nReplace each of these keys: deleting the line does not remove it from history.');process.exit(1);}
 console.log(`No live keys in ${lines} added lines of history`);
}
