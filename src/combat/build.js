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
