// Submit exactly the same intent and alternative visual evidence to the native structured
// and unstructured test windows. The test-side journal never feeds the route decision.
export function nativeIntent(window:string, index:number) {
  return {window,action:"click",label:"Search",expect:{test_id:"Result",value:`Ready ${index+1}`},visual:{
    active:true,within:{x:12,y:80,width:736,height:220},anchor:{x:22,y:22,width:46,height:28},
    expect:{x:630,y:326,width:60,height:24,match:"#32CD32"},
  }};
}
