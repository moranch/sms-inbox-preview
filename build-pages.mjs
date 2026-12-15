import {build} from 'esbuild';
import {mkdir,copyFile,writeFile} from 'node:fs/promises';
const out=new URL('./.pages-dist/',import.meta.url);
await mkdir(out,{recursive:true});
for(const file of ['index.html','style.css','shared.js','activity.js','inbox.js']){
  await copyFile(new URL('./'+file,import.meta.url),new URL(file,out));
}
await build({entryPoints:[new URL('./_worker.js',import.meta.url).pathname.replace(/^\/([A-Za-z]:)/,'$1')],
  outfile:new URL('_worker.js',out).pathname.replace(/^\/([A-Za-z]:)/,'$1'),bundle:true,format:'esm',platform:'neutral',target:'es2022',minify:false});
await writeFile(new URL('_headers',out),"/*\n  Cache-Control: no-store\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: no-referrer\n  Content-Security-Policy: default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'\n");
await writeFile(new URL('404.html',out),'<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>页面不存在</title><h1>页面不存在</h1><a href="/">返回首页</a></html>');
await writeFile(new URL('.assetsignore',out),'_worker.js\n');
console.log('Cloudflare Pages output .pages-dist/');
