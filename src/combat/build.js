export const directions=['below','front','left','right','back'];
export const buildActions=[...directions.map(k=>'place_'+k),'place_water','collect_water'];
export const buildFields=['blocks','waterBucket','emptyBucket','headroom',...buildActions].map(k=>'build.'+k);

export function offsets(x,z) {
  const a=Math.abs(x)>=Math.abs(z)?Math.sign(x):0, b=a?0:Math.sign(z)||1;
  return {below:[0,0],front:[a,b],left:[b,-a],right:[-b,a],back:[-a,-b]};
}

export function buildVector(b={}) {
  return [(b.count??0)/64,+!!b.water,+!!b.bucket,(b.headroom??0)/4,...buildActions.map(k=>+!!b[k])];
}

// Relative to the combat heading. One decision can remove at most one block.
export const digActions=['dig_front','dig_front_up','dig_front_down','dig_left','dig_right','dig_back','dig_below','dig_above'];
export const digFields=digActions.map(k=>'build.'+k+'.time');
export const digVector=(b={})=>digActions.map(k=>(b[k]?.ms??0)/2000);
export function digOffsets(x,z) {
  const {front:[f,r],left,right,back}=offsets(x,z);
  return {dig_front:[f,0,r],dig_front_up:[f,1,r],dig_front_down:[f,-1,r],
    dig_left:[left[0],0,left[1]],dig_right:[right[0],0,right[1]],
    dig_back:[back[0],0,back[1]],dig_below:[0,-1,0],dig_above:[0,2,0]};
}

// Keep placement-only practice and give both sides of a paired duel identical supplies.
export function practice(seed) {
  const slot=Math.floor(seed/2)%5;
  return {dig:slot!==0,blocks:slot===1?0:16,roof:slot===3};
}
