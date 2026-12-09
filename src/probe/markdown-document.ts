import MarkdownIt from 'markdown-it'

type Kind='paragraph'|'heading'|'blockquote'|'bullet_list'|'ordered_list'|'list_item'|'table'|'thead'|'tbody'|'tr'|'th'|'td'|'inline'|'text'|'strong'|'em'|'s'|'link'|'code_inline'|'code'|'hr'|'image'
export type MarkdownNode={kind:Kind;children:MarkdownNode[];text?:string;level?:number;start?:number;language?:string;destination?:string}
type Token={type:string;nesting:number;tag:string;content:string;info:string;children?:Token[]|null;attrGet(name:string):string|number|null}
export type MarkdownDocument={mode:'formatted';nodes:MarkdownNode[]}|{mode:'plain';reason:'size'|'unsupported'}
const parser=new MarkdownIt({html:false,linkify:false,typographer:false,maxNesting:20})
const containers=new Set<Kind>(['paragraph','heading','blockquote','bullet_list','ordered_list','list_item','table','thead','tbody','tr','th','td','strong','em','s','link'])
const maxCharacters=64000
const maxNodes=2400

/** Read-only document projection. No HTML renderer, network loads or action URLs. */
export function parseMarkdownDocument(source:string):MarkdownDocument{
  if(source.length>maxCharacters)return {mode:'plain',reason:'size'}
  let count=0
  const make=(kind:Kind,extra:Partial<MarkdownNode>={}):MarkdownNode=>{
    if(++count>maxNodes)throw new Error('node budget')
    return {kind,children:[],...extra}
  }
  const parse=(tokens:Token[]):MarkdownNode[]=>{
    const root:MarkdownNode[]=[]
    const stack:MarkdownNode[]=[]
    const append=(node:MarkdownNode)=>(stack.at(-1)?.children??root).push(node)
    for(const token of tokens){
      if(token.nesting===1){
        const kind=token.type.replace(/_open$/u,'') as Kind
        if(!containers.has(kind))throw new Error('unknown block')
        const node=make(kind)
        if(kind==='heading')node.level=Number(token.tag.slice(1))
        if(kind==='ordered_list')node.start=Number(token.attrGet('start')??'1')
        if(kind==='link')node.destination=String(token.attrGet('href')??'')
        append(node);stack.push(node)
      }else if(token.nesting===-1){
        const node=stack.pop()
        if(!node||node.kind!==token.type.replace(/_close$/u,''))throw new Error('unbalanced block')
      }else{
        switch(token.type){
          case 'inline':append(make('inline',{children:parse(token.children??[])}));break
          case 'text':case 'text_special':append(make('text',{text:token.content}));break
          case 'softbreak':case 'hardbreak':append(make('text',{text:'\n'}));break
          case 'code_inline':append(make('code_inline',{text:token.content}));break
          case 'fence':case 'code_block':append(make('code',{text:token.content,language:token.info.trim().split(/\s+/u)[0]??''}));break
          case 'hr':append(make('hr'));break
          case 'image':
            // Keep the visible alt text and destination; never fetch images.
            append(make('image',{text:token.content,destination:String(token.attrGet('src')??'')}));break
          default:throw new Error('unsupported token')
        }
      }
    }
    if(stack.length)throw new Error('unbalanced document')
    return root
  }
  try{return {mode:'formatted',nodes:parse(parser.parse(source,{}))}}
  catch{return {mode:'plain',reason:'unsupported'}}
}
