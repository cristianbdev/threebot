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
test('eight observed messages give an honest advisory with dismiss',async()=>{
 const items=Object.fromEntries(Array.from({length:8},(_,i)=>{const id=`m${i}`;return [id,{id,messageId:id,threadId:'a',senderThreadId:'b',runId:'r',type:'user_message',text:`From Beta: ${i}`,startedAt:'2026-01-01T00:00:00Z',updatedAt:'2026-01-01T00:00:00Z'}];}));
 const ui=await mount({a:empty({items}),b:empty()});assert.match(ui.host.textContent,/8 bot-to-bot messages observed/);assert.match(ui.host.textContent,/not a pause/);
 assert.ok(button(ui.host,'Continue'));await act(async()=>button(ui.host,'Dismiss').click());assert.doesNotMatch(ui.host.textContent,/8 bot-to-bot messages observed/);await unmount(ui);
});
test('Continue is single flight and leaves the card available after an error',async()=>{
 const items=Object.fromEntries(Array.from({length:8},(_,i)=>{const id=`c${i}`;return [id,{id,messageId:id,threadId:'a',senderThreadId:'b',runId:'r',type:'user_message',text:`From Beta: ${i}`,startedAt:'2026-01-01T00:00:00Z',updatedAt:'2026-01-01T00:00:00Z'}];}));
 let reject;let calls=0;t3.dispatch=()=>{calls++;return new Promise((_,fail)=>{reject=fail;});};
 const ui=await mount({a:empty({items}),b:empty()});
 await act(async()=>{const action=button(ui.host,'Continue');action.click();action.click();});
 assert.equal(calls,1);assert.equal(button(ui.host,'Continuing').disabled,true);
 await act(async()=>reject(new Error('failed')));assert.match(ui.host.textContent,/Could not send. Try again/);assert.equal(button(ui.host,'Continue').disabled,false);
 await unmount(ui);
});

test('watchdog notice presents uncertain status and clears when the thread finishes',async()=>{
 const previous=globalThis.fetch;globalThis.fetch=async()=>new Response(JSON.stringify({a:{signal:'quiet',detail:'No progress for over an hour'}}),{status:200});
 const host=document.createElement('main');document.body.append(host);const root=createRoot(host);
 await act(async()=>{root.render(h(WatchdogNotice,{bot:alpha,threadId:'a',active:true}));await new Promise(resolve=>setTimeout(resolve,0));});
 assert.match(host.textContent,/This task may be stuck/);assert.ok(host.querySelector('[role="status"]'));assert.equal(host.querySelector('a').getAttribute('href'),'?thread=a');
 await act(async()=>root.render(h(WatchdogNotice,{bot:alpha,threadId:'a',active:false})));assert.doesNotMatch(host.textContent,/may be stuck/);
 await act(async()=>root.unmount());host.remove();globalThis.fetch=previous;
});
