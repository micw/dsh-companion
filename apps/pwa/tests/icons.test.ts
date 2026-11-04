import test from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { readFile } from 'node:fs/promises';
test('generated install icons are deterministic valid RGB PNG at manifest sizes',async()=>{
  const modulePath = new URL('../icons.mjs',import.meta.url).href;
  const {iconPNG} = await import(modulePath);
  const manifest=JSON.parse(await readFile(new URL('../public/manifest.webmanifest',import.meta.url),'utf8'));
  for (const size of [192,512]) {
    const png:Buffer=iconPNG(size); assert.deepEqual(png,iconPNG(size));
    assert.deepEqual([...png.subarray(0,8)],[137,80,78,71,13,10,26,10]);
    assert.equal(png.readUInt32BE(16),size); assert.equal(png.readUInt32BE(20),size);
    assert.equal(png[24],8); assert.equal(png[25],2);
    const compressed:Buffer[]=[]; let offset=8;
    while(offset<png.length) {const length=png.readUInt32BE(offset),type=png.toString('ascii',offset+4,offset+8);if(type==='IDAT')compressed.push(png.subarray(offset+8,offset+8+length));offset+=length+12;}
    assert.equal(inflateSync(Buffer.concat(compressed)).length,size*(size*3+1));
    assert.ok(manifest.icons.some((i:any)=>i.src===`./icon-${size}.png`&&i.sizes===`${size}x${size}`&&i.type==='image/png'));
  }
});
