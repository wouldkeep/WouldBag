// Strict, read-only ZIP subset for local Office packages. No extraction to disk.
// Accept ordinary single-volume Office files only. Unsupported variants fail closed.
(() => {
  const check = pass => { if (!pass) throw Error('不支持此压缩结构或校验未通过。'); };
  const table = Uint32Array.from({length:256}, (_, v) => {
    for (let j=0; j<8; j++) v=(v>>>1) ^ ((v&1)?0xedb88320:0);
    return v;
  });
  function crc(bytes) {
    let v=0xffffffff;
    for (const c of bytes) v=(v>>>8)^table[(v^c)&255];
    return (~v)>>>0;
  }
  function audit(bytes) {
    const size=bytes.byteLength;
    check(size>=22 && size<=10*1024*1024);
    const data=new DataView(bytes.buffer,bytes.byteOffset,size);
    const word=p=>data.getUint16(p,true);
    const dword=p=>data.getUint32(p,true);
    const end=size-22;
    check(dword(end)===0x06054b50 && dword(end+4)===0 && word(end+20)===0);
    const count=word(end+10);
    const base=dword(end+16);
    check(word(end+8)===count && count>0 && count<=1024 && base+dword(end+12)===end);
    const seen=new Set(), entries=new Map(), spans=[];
    const utf=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
    let pos=base, total=0;
    const extras=(at,n)=>{
      const stop=at+n;
      while(at<stop){
        check(at+4<=stop);
        const tag=word(at), length=word(at+2);
        // Ignore timestamp, alignment, and ordinary attribute records only.
        check([0x000a,0x5455,0x7875,0x000d,0x5855,0xa220,0x1986,0xffff].includes(tag));
        at+=4+length;
      }
      check(at===stop);
    };
    for(let i=0;i<count;i++){
      check(pos+46<=end && dword(pos)===0x02014b50 && word(pos+34)===0);
      const offset=dword(pos+42);
      const flags=word(pos+8), method=word(pos+10);
      const checksum=dword(pos+16), compressed=dword(pos+20), raw=dword(pos+24);
      const length=word(pos+28), extra=word(pos+30);
      check([0,8].includes(method) && !(flags & ~0x806) && (method===8||raw===compressed));
      check(raw<=12*1024*1024 && raw<=Math.max(1024,compressed*160) && (total+=raw)<=32*1024*1024);
      check(word(pos+32)===0 && length>0 && length<=384 && pos+46+length+extra<=end);
      check(offset+30+length<=base && dword(offset)===0x04034b50);
      check(word(offset+6)===flags && word(offset+8)===method && word(offset+26)===length &&
            dword(offset+14)===checksum && dword(offset+18)===compressed && dword(offset+22)===raw);
      const mode=(dword(pos+38)>>>16)&0xf000;
      check([0,0x4000,0x8000].includes(mode));
      const nameBytes=bytes.subarray(pos+46,pos+46+length);
      check(nameBytes.every((v,j)=>v===bytes[offset+30+j]));
      const name=utf.decode(nameBytes);
      check(/^[a-z0-9_~.\-\[\] /]+$/i.test(name) && name.length===length);
      const canonical=name.replace(/\/$/,'').toLowerCase();
      check(!seen.has(canonical) && canonical.split('/').every(x=>x && x===x.trim() && !x.endsWith('.') &&
        !['__proto__','prototype','constructor'].includes(x)));
      check(!/(?:activeX|embeddings|scripts|vbaProject|vbadata|oleObject|externalLinks|macrosheets|customUI|webextensions|attachedToolbars)/i.test(name));
      check(!/\.(?:bin|exe|cmd|com|dll|ps1|vbs|jar|js|htm|html|svg|xsl|rels\.xml)$/i.test(name));
      check(!/\.(?:xml|rels)$/i.test(name)||raw<=2*1024*1024);
      seen.add(canonical);
      const headerExtra=word(offset+28), start=offset+30+length+headerExtra;
      check(start+compressed<=base && (!name.endsWith('/') || !raw));
      extras(pos+46+length,extra);
      extras(offset+30+length,headerExtra);
      spans.push([offset,start+compressed]);
      entries.set(name,{start,compressed,method,crc:checksum,size:raw});
      pos+=46+length+extra;
    }
    check(pos===end);
    let next=0;
    for(const [left,right] of spans.sort((a,b)=>a[0]-b[0])){
      check(left===next);next=right;
    }
    check(next===base && entries.has('[Content_Types].xml'));
    return entries;
  }
  function open(bytes,codec) {
    const entries=audit(bytes);
    const files=new Map();
    for(const [name,m] of entries){
      const src=bytes.subarray(m.start,m.start+m.compressed);
      const bin=m.method===0?src:codec.inflateSync(src,{out:new Uint8Array(m.size+1)});
      check(bin.length===m.size && crc(bin)===m.crc);
      files.set(name,bin);
    }
    return {entries,read:name=>{check(files.has(name));return files.get(name)}};
  }
  globalThis.WouldBagArchive=Object.freeze({audit,crc,open});
})();

