// PyTorch OIHW cross-correlation, zero padding, stride 1. The V5.5 grid is
// row-major in (forward, right), with four extra look-ahead tiles at the end.
function convolution(weights,input,channels) {
  const out=new Float32Array(24*25);
  for(let oc=0;oc<24;oc++) for(let y=0;y<5;y++) for(let x=0;x<5;x++) {
    let value=weights.b[oc];
    for(let ic=0;ic<channels;ic++) for(let j=0;j<3;j++) {
      const row=y+j-1;
      if(row<0||row>4)continue;
      for(let i=0;i<3;i++){
        const col=x+i-1;
        if(col>=0 && col<5) value+=input[ic*25+row*5+col]*weights.w[((oc*channels+ic)*3+j)*3+i];
      }
    }
    out[oc*25+y*5+x]=Math.max(0,value);
  }
  return out;
}

const sigmoid=x=>1/(1+Math.exp(-x));
function linear({w,b},x) {
  const out=new Float32Array(b.length);
  for(let i=0,k=0;i<b.length;i++) {
    let v=b[i];
    for(let j=0;j<x.length;j++) v+=w[k++]*x[j];
    out[i]=v;
  }
  return out;
}

export function recurrent(memory,network,grid,vector) {
  const lstm=network.arch==='CNN+LSTM';
  const gates=lstm?1024:768,width=grid.offset+600+64;
  const read=({weight,bias},n,m)=>({w:vector(weight,n*m),b:vector(bias,m)});
  const conv=[read(memory.conv[0],17*9,24),read(memory.conv[1],24*9,24)];
  const front=read(memory.front,68,64);
  const cell=k=>read({weight:memory.cell['weight_'+k],bias:memory.cell['bias_'+k]},k==='ih'?width:256,gates);
  const input=cell('ih'), hidden=cell('hh');
  const h=new Float32Array(256), c=new Float32Array(256);
  function step(tiles) {
    const image=new Float32Array(25*17);
    for(let i=0;i<25;i++) for(let j=0;j<17;j++) image[j*25+i]=tiles[grid.offset+17*i+j];
    const x=new Float32Array(width+256);
    x.set(tiles.subarray(0,grid.offset));
    x.set(convolution(conv[1],convolution(conv[0],image,17),24),grid.offset);
    x.set(linear(front,tiles.subarray(grid.offset+425)).map(Math.tanh),grid.offset+600);
    const a=linear(input,x.subarray(0,width)),b=linear(hidden,h);
    for(let i=0;i<256;i++){
      const first=sigmoid(a[i]+b[i]),second=sigmoid(a[i+256]+b[i+256]);
      if(lstm) {
        c[i]=second*c[i]+first*Math.tanh(a[i+512]+b[i+512]);
        h[i]=sigmoid(a[i+768]+b[i+768])*Math.tanh(c[i]);
      } else {
        const n=Math.tanh(a[i+512]+first*b[i+512]);
        h[i]=(1-second)*n+second*h[i];
      }
    }
    x.set(h,width);
    return x;
  }
  step.reset=()=>{h.fill(0);c.fill(0);};
  return step;
}
