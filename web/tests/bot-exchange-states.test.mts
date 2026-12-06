import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import { Window } from 'happy-dom';
import { buildOnce, domWindow, entryChunk } from './support.mts';
const window = domWindow(new Window({ url: 'http://exchange.test' }));
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Event', 'localStorage', 'location', 'IntersectionObserver', 'requestAnimationFrame', 'cancelAnimationFrame']) Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const src = fileURLToPath(new URL('../src/', import.meta.url));
const bundle = await buildOnce({ configFile:false, logLevel:'silent', define:{'process.env.NODE_ENV':'"development"'}, plugins:[{ name:'exchange-states', resolveId:id=>id.endsWith('virtual:exchange-states')?'\0exchange-states':undefined, load:id=>id==='\0exchange-states'?`
 export { BotExchange } from ${JSON.stringify(src + 'components/BotExchange.tsx')};
 export { WatchdogNotice } from ${JSON.stringify(src + 'components/WatchdogNotice.tsx')};
 export { useApp } from ${JSON.stringify(src + 'store.ts')};
 export { t3 } from ${JSON.stringify(src + 'lib/t3.ts')};
 export { createElement, act } from 'react'; export { createRoot } from 'react-dom/client';`:undefined }], ssr:{noExternal:true}, build:{ssr:'virtual:exchange-states',write:false} });
const chunk=entryChunk(bundle); assert.ok(chunk);
const dir=await mkdtemp(join(tmpdir(),'exchange-states-')); const file=join(dir,'test.mjs'); await writeFile(file,chunk.code);
const { BotExchange, WatchdogNotice, useApp, t3, createElement:h, act, createRoot }=await import(pathToFileURL(file).href);
const alpha={slug:'alpha',name:'Alpha',mainThreadId:'a',color:'teal',shape:'blob'};
const beta={...alpha,slug:'beta',name:'Beta',mainThreadId:'b'};
const empty=(extra={})=>({items:{},runs:{},requests:{},subagents:{},loaded:true,...extra});
let subscriptions=0;
t3.stream=()=>{subscriptions++; return {cancel(){},done:new Promise(()=>{})};};
const button=(host,text)=>[...host.querySelectorAll('button')].find(b=>b.textContent.includes(text));
async function mount(data){useApp.setState({threadData:data,bots:{alpha,beta},offline:false,dialog:null,exchangeBotSlug:'beta'});const host=document.createElement('main');document.body.append(host);const root=createRoot(host);try { await act(async()=>root.render(h(BotExchange,{bot:alpha,other:beta}))); } catch (e) { if (e instanceof AggregateError) throw e.errors[0]; throw e; } return {host,root};}
async function unmount({host,root}){await act(async()=>root.unmount());host.remove();}
after(async()=>{for (const channel of channels) { channel.port1.close(); channel.port2.close(); } await window.happyDOM.close();await rm(dir,{recursive:true});});
test('loading, empty and partial failure are distinct and retry resubscribes',async()=>{
 const ui=await mount({a:empty(),b:empty({loaded:false})});
 assert.match(ui.host.textContent,/Loading exchange/); assert.doesNotMatch(ui.host.textContent,/No messages/);
 await act(async()=>useApp.setState({threadData:{a:empty(),b:empty()}})); assert.match(ui.host.textContent,/No messages between/);
 const item={id:'m',messageId:'m',threadId:'a',senderThreadId:'b',runId:'r',type:'user_message',text:'From Beta: Available',startedAt:'2026-01-01T00:00:00Z',updatedAt:'2026-01-01T00:00:00Z'};
 await act(async()=>useApp.setState({threadData:{a:empty({items:{m:item}}),b:empty({loaded:false,loadError:true})}}));
 assert.match(ui.host.textContent,/Some exchange history could not be loaded/);assert.match(ui.host.textContent,/Available/);assert.doesNotMatch(ui.host.textContent,/No messages between/);
 const before=subscriptions;await act(async()=>button(ui.host,'Retry').click());assert.equal(subscriptions,before+1);
 await unmount(ui);
});
const eight=()=>Object.fromEntries(Array.from({length:8},(_,i)=>{const id=`m${i}`;return [id,{id,messageId:id,threadId:'a',senderThreadId:'b',runId:'r',type:'user_message',text:`From Beta: ${i}`,startedAt:'2026-01-01T00:00:00Z',updatedAt:'2026-01-01T00:00:00Z'}];}));
test('eight observed messages give an honest advisory under the transcript',async()=>{
 const ui=await mount({a:empty({items:eight()}),b:empty()});
 const advisory=ui.host.querySelector('[role="region"]');assert.ok(advisory,'the advisory is a labelled region');
 assert.equal(advisory.getAttribute('aria-label'),'Bot-to-bot advisory: 8 messages observed');
 assert.match(advisory.textContent,/8 bot-to-bot messages observed/);
 assert.doesNotMatch(advisory.textContent,/not a pause/);
 // At the bottom of the scrolled transcript, not above hundreds of messages.
 assert.equal(advisory.parentElement.lastElementChild,advisory);
 assert.ok(advisory.parentElement.querySelector('article'));
 const send=button(advisory,'Send "Continue" to Alpha');assert.ok(send);assert.match(send.className,/border border-line/);
 assert.ok(button(advisory,'Dismiss'));
 await act(async()=>button(ui.host,'Dismiss').click());assert.ok(!ui.host.querySelector('[role="region"]'));
 await unmount(ui);
});
test('Continue is single flight and leaves the card available after an error',async()=>{
 let reject;let calls=0;t3.dispatch=()=>{calls++;return new Promise((_,fail)=>{reject=fail;});};
 const ui=await mount({a:empty({items:eight()}),b:empty()});
 await act(async()=>{const action=button(ui.host,'Send "Continue" to Alpha');action.click();action.click();});
 assert.equal(calls,1);assert.equal(button(ui.host,'Sending').disabled,true);
 await act(async()=>reject(new Error('failed')));
 const alert=ui.host.querySelector('[role="alert"]');assert.ok(alert,'the send error is an alert');
 assert.match(alert.textContent,/Could not send\. Try again/);assert.match(alert.className,/text-danger/);
 assert.equal(button(ui.host,'Send "Continue" to Alpha').disabled,false);
 await unmount(ui);
});
test('the retry button sits beside the partial-failure text, not inside it',async()=>{
 const item={id:'m',messageId:'m',threadId:'a',senderThreadId:'b',runId:'r',type:'user_message',text:'From Beta: Available',startedAt:'2026-01-01T00:00:00Z',updatedAt:'2026-01-01T00:00:00Z'};
 const ui=await mount({a:empty({items:{m:item}}),b:empty({loaded:false,loadError:true})});
 const retry=button(ui.host,'Retry');assert.ok(retry);
 assert.match(retry.className,/(^| )inline-flex min-h-11 items-center/);
 assert.match(retry.className,/focus-visible:outline-2/);
 assert.ok(!retry.closest('p'),'a 44px control must not stretch a paragraph line');
 assert.match(ui.host.textContent,/Available/);
 await unmount(ui);
});

test('the stuck-task live region is mounted before the notice and gains the text in place',async()=>{
 const previous=globalThis.fetch;let deliver:(response:Response)=>void=()=>{};
 globalThis.fetch=()=>new Promise<Response>((resolve)=>{deliver=resolve;});
 const host=document.createElement('main');document.body.append(host);const root=createRoot(host);
 await act(async()=>{root.render(h(WatchdogNotice,{bot:alpha,threadId:'a',active:true}));await new Promise(resolve=>setTimeout(resolve,0));});
 const region=host.querySelector('[role="status"]');assert.ok(region,'the live region exists before there is anything to announce');
 assert.equal(region.childElementCount,0);
 await act(async()=>{deliver(new Response(JSON.stringify({a:{signal:'quiet',detail:'No progress for over an hour'}}),{status:200}));await new Promise(resolve=>setTimeout(resolve,0));});
 assert.equal(host.querySelector('[role="status"]'),region,'the same live region announces the notice');
 assert.match(region.textContent,/This task may be stuck/);assert.match(region.textContent,/No progress for over an hour/);
 assert.ok(!region.querySelector('a'),'no dead Open thread link inside that same thread');
 const dismiss=button(region,'Dismiss');assert.ok(dismiss);assert.match(dismiss.className,/min-h-11/);
 await act(async()=>dismiss.click());assert.doesNotMatch(region.textContent,/may be stuck/);assert.equal(host.querySelector('[role="status"]'),region);
 await act(async()=>root.render(h(WatchdogNotice,{bot:alpha,threadId:'a',active:false})));assert.ok(!host.querySelector('[role="status"]'));
 await act(async()=>root.unmount());host.remove();globalThis.fetch=previous;
});
test('a notice for another conversation links to it with a full hit area',async()=>{
 const previous=globalThis.fetch;globalThis.fetch=async()=>new Response(JSON.stringify({child:{signal:'failing',detail:'Several tool calls failed'}}),{status:200});
 const host=document.createElement('main');document.body.append(host);const root=createRoot(host);
 await act(async()=>{root.render(h(WatchdogNotice,{bot:alpha,threadId:'child',currentThreadId:'a',active:true}));await new Promise(resolve=>setTimeout(resolve,0));});
 const link=host.querySelector('a');assert.ok(link,'a notice about another thread links to it');
 assert.equal(link.getAttribute('href'),'?thread=child');assert.match(link.className,/inline-flex min-h-11 items-center/);
 assert.ok(!button(host,'Dismiss'));
 await act(async()=>root.unmount());host.remove();globalThis.fetch=previous;
});
