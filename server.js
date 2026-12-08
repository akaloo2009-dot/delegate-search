const http = require("http");
const fs = require("fs");
const path = require("path");

const root = __dirname;
const port = Number(process.env.PORT || 3000);
const searxngUrl = process.env.SEARXNG_URL || "http://127.0.0.1:8080";

async function discoverPublicSearxng() {
  try {
    const response = await fetch("https://searx.space/data/instances.json", {headers:{"Accept":"application/json","User-Agent":"Delegate-Search/1.0"}});
    if(!response.ok) return [];
    const data = await response.json();
    const instances = data.instances || data;
    return Object.entries(instances).filter(([url, status]) =>
      /^https:\/\//.test(url) && status && status.network_type !== "tor"
    ).sort(([,a],[,b]) => (a.timing?.search?.p50 || 9999) - (b.timing?.search?.p50 || 9999)).map(([url]) => url).slice(0,4);
  } catch(_) {
    return [];
  }
}

async function fetchSearxng(q) {
  const bases = [searxngUrl, ...(await discoverPublicSearxng())];
  let firstError = null;
  for(const base of [...new Set(bases)]) {
    const query = new URLSearchParams({q, format:"json", language:"en"});
    try {
      const upstream = await fetch(base.replace(/\/$/,"") + "/search?" + query.toString(), {headers:{"Accept":"application/json","User-Agent":"Delegate-Search/1.0"}, signal:AbortSignal.timeout(base===searxngUrl ? 4000 : 3000)});
      if(!upstream.ok) { firstError = new Error(base + " returned " + upstream.status); continue; }
      const contentType = upstream.headers.get("content-type") || "";
      if(!contentType.includes("json")) { firstError = new Error(base + " did not return JSON"); continue; }
      const data = await upstream.json();
      if(Array.isArray(data.results)) return data.results;
      firstError = new Error(base + " returned no result list");
    } catch(error) {
      firstError = error;
    }
  }
  throw firstError || new Error("No SearXNG instance was reachable");
}

function decodeXml(value) {
  return value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,"$1").replace(/&amp;/g,"&").replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/&quot;/g,'"').replace(/&#39;|&apos;/g,"'").replace(/<[^>]*>/g," ").replace(/\s+/g," ").trim();
}

function decodeBingLink(link) {
  try {
    const url = new URL(link);
    const encoded = url.searchParams.get("u") || "";
    if(encoded.startsWith("a1")) {
      const decoded = Buffer.from(encoded.slice(2),"base64").toString("utf8");
      if(/^https?:\/\//.test(decoded)) return decoded;
    }
  } catch(_) {}
  return link;
}

async function fetchVerifiedNewsRss(q) {
  const feeds=["https://www.aljazeera.com/xml/rss/all.xml","https://feeds.reuters.com/reuters/worldNews","https://feeds.bbci.co.uk/news/world/rss.xml","https://rss.apnews.com/apnews/top-news","https://www.timesofisrael.com/feed/","https://www.france24.com/en/rss"];
  const terms=q.toLowerCase().split(/[^a-z0-9]+/).filter(word=>word.length>2);
  const items=[];
  for(const feedUrl of feeds){
    try{
      const response=await fetch(feedUrl,{headers:{"User-Agent":"Mozilla/5.0 Delegate Research","Accept":"application/rss+xml,application/xml,text/xml,*/*"},signal:AbortSignal.timeout(8000)});
      if(!response.ok) continue;
      const xml=await response.text();
      for(const block of xml.match(/<(?:item|entry)>[\s\S]*?<\/(?:item|entry)>/gi||[])){
        const get=tag=>{const match=block.match(new RegExp("<"+tag+"[^>]*>([\\s\\S]*?)<\\/"+tag+">","i"));return match?decodeXml(match[1]):""};
        const title=get("title"); let link=get("link");
        if(!link){const match=block.match(/<link[^>]+href=["']([^"']+)/i);link=match?match[1]:""}
        const snippet=get("description")||get("summary")||title;
        const searchable=(title+" "+snippet).toLowerCase();
        if(title&&/^https?:\/\//.test(link)&&(terms.length===0||terms.some(term=>searchable.includes(term)))) items.push({title,url:link,content:snippet});
      }
    }catch(_){}
  }
  const unique=[];
  for(const item of items) if(!unique.some(existing=>existing.url===item.url)) unique.push(item);
  if(!unique.length) throw new Error("Verified news feeds returned no usable items");
  return unique.slice(0,20);
}

async function fetchBingHtml(q) {
  const url = "https://www.bing.com/search?cc=US&mkt=en-US&setlang=en-US&count=20&q=" + encodeURIComponent(q);
  const response = await fetch(url, {headers:{"Accept":"text/html,application/xhtml+xml","Accept-Language":"en-US,en;q=0.9","User-Agent":"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"}, signal:AbortSignal.timeout(15000)});
  if(!response.ok) throw new Error("Bing returned " + response.status);
  const html = await response.text();
  const items = [];
  for(const block of html.match(/<li class="b_algo"[\s\S]*?<\/li>/gi || [])) {
    const heading = block.match(/<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if(!heading) continue;
    const paragraph = block.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    const title = decodeXml(heading[2]);
    const snippet = paragraph ? decodeXml(paragraph[1]) : "";
    let link = decodeBingLink(decodeXml(heading[1]).replace(/&amp;/g,"&"));
    if(title && link && /^https?:\/\//.test(link)) items.push({title,url:link,content:snippet});
  }
  if(!items.length) throw new Error("Bing returned no usable organic items");
  return items;
}

async function fetchGoogleHtml(q) {
  const url = "https://www.google.com/search?hl=en&num=20&q="+encodeURIComponent(q);
  const response = await fetch(url,{headers:{"User-Agent":"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36","Accept":"text/html,application/xhtml+xml","Accept-Language":"en-US,en;q=0.9"},signal:AbortSignal.timeout(15000)});
  if(!response.ok) throw new Error("Google HTML returned "+response.status);
  const html = await response.text();
  const items=[];
  const linkPattern=/<a[^>]+href="(?:\/url\?q=|)(https?:[^"&]+|\/url\?q=[^"]+)"[^>]*>(?:<h3[^>]*>)?([\s\S]{3,240}?)(?:<\/h3>)?<\/a>/gi;
  for(const match of html.matchAll(linkPattern)) {
    let link = decodeXml(match[1]).replace(/&amp;/g,"&");
    if(link.startsWith("/url?q=")) {
      try { link=new URL(link,"https://www.google.com").searchParams.get("q")||link; } catch(_) {}
    }
    if(!/^https?:\/\//.test(link)) continue;
    const title=decodeXml(match[2].replace(/<[^>]+>/g," ")).replace(/\s+/g," ").trim();
    if(!title) continue;
    items.push({title,url:link,content:""});
  }
  const blockPattern=/<div class="[^"]*(?:MjjYud|BNeawe|WZtj3d)[^"]*"[\s\S]*?<a[^>]+href="([^"]+)"[^>]*>[\s\S]*?<h3[^>]*>([\s\S]*?)<\/h3>/gi;
  for(const match of html.matchAll(blockPattern)) {
    let link=decodeXml(match[1]).replace(/&amp;/g,"&");
    if(!/^https?:\/\//.test(link)) continue;
    const title=decodeXml(match[2].replace(/<[^>]+>/g," ")).replace(/\s+/g," ").trim();
    if(title&&!items.some(item=>item.url===link)) items.push({title,url:link,content:""});
  }
  if(!items.length) throw new Error("Google HTML returned no usable organic items");
  return items;
}

async function fetchOpenAlexWorks(q) {
  const response=await fetch("https://api.openalex.org/works?search="+encodeURIComponent(q)+"&per-page=20",{headers:{"Accept":"application/json","User-Agent":"Delegate-Search/1.0"},signal:AbortSignal.timeout(15000)});
  if(!response.ok) throw new Error("OpenAlex works returned "+response.status);
  const data=await response.json();
  return (data.results||[]).flatMap(work=>{
    const link=work.primary_location?.landing_page_url||work.doi||work.id;
    if(!link) return [];
    if(!/^https?:\/\//.test(link)) {
      if(typeof link==="string"&&link.startsWith("https://doi.org/")) return [{title:work.title||"OpenAlex research",url:link,content:work.relevance_score?"OpenAlex research result":"Research result",host:new URL(link).hostname,type:"org"}];
      return [];
    }
    let host=""; try{host=new URL(link).hostname.replace(/^www\./,"")}catch(_){return []}
    const snippet=[work.publication_year?String(work.publication_year):"",Array.isArray(work.authorships)?work.authorships.slice(0,3).map(a=>a.author?.display_name).filter(Boolean).join(", "):""].filter(Boolean).join(" — ")||"OpenAlex research result";
    return [{title:work.title||host,url:link,content:snippet,host,type:"org"}];
  }).slice(0,20);
}

async function fetchOpenAlexOrganisations(q) {
  const url="https://api.openalex.org/institutions?search="+encodeURIComponent(q)+"&per-page=20";
  const response=await fetch(url,{headers:{"Accept":"application/json","User-Agent":"Delegate-Search/1.0 mailto:support@delegatesearch.org"},signal:AbortSignal.timeout(15000)});
  if(!response.ok) throw new Error("OpenAlex returned "+response.status);
  const data=await response.json();
  return (data.results||[]).flatMap(institution=>{
    const link=institution.homepage_url||institution.works_api_url||institution.id;
    if(!link) return [];
    let host="";
    try { host=new URL(link).hostname.replace(/^www\./,""); } catch(_) { return []; }
    if(host=== "openalex.org") return [];
    const title=institution.display_name||host;
    const country=institution.country_code?", "+institution.country_code:"";
    const works=typeof institution.works_count==="number"?institution.works_count.toLocaleString()+" works":"Institutional research organisation";
    return [{title,url:link,content:works+country,host,type:"org"}];
  }).slice(0,20);
}

const liveCache = new Map();
const answerCache = new Map();

async function fetchLiveResults(q, type, country) {
  const key = JSON.stringify([q,type,country]);
  const cached = liveCache.get(key);
  if(cached && Date.now()-cached.time < 5*60*1000) return cached.value;

  let domains = type === "un" ? un : type === "igo" ? igo : type === "ngo" ? ngo : type === "news" ? news : type === "org" ? organisations : [];
  const restrictions = type === "gov"
    ? "(site:.gov OR site:.gov.uk OR site:.gov.au OR site:.gc.ca OR site:.gouv.fr OR site:.gov.in OR site:.gov.cn OR site:.go.jp)"
    : domains.length ? "("+domains.map(domain => "site:"+domain).join(" OR ")+")" : "";
  const countryRestriction = country && countries[country] ? " ("+countries[country].map(domain=>"site:"+domain).join(" OR ")+")" : "";
  const countryText = country ? " "+country : "";
  const providerQuery = [q,countryText,restrictions,countryRestriction].filter(Boolean).join(" ");

  let results = null, engine = "SearXNG";
  if(type === "news") {
    try { results = await fetchVerifiedNewsRss(q); engine = "Verified news RSS"; } catch(_) {}
  }
  if(type === "all") {
    let combined=[];
    try { const worksResults = await fetchOpenAlexWorks(q+countryText); combined=combined.concat(worksResults||[]); } catch(_) {}
    if(country && countryRestriction) {
      try { const googleCountry=await fetchGoogleHtml(q+" "+country+" official position statistics solutions problems"+countryRestriction); combined=combined.concat(googleCountry||[]); } catch(_) {}
      try { const bingCountry=await fetchBingHtml(q+" "+country+" official position statistics solutions problems"+countryRestriction); combined=combined.concat(bingCountry||[]); } catch(_) {}
    }
    try { const googleGeneral=await fetchGoogleHtml(q+countryText+" climate emissions adaptation policy solutions problems -chatgpt -pinterest -facebook"); combined=combined.concat(googleGeneral||[]); } catch(_) {}
    const unique=[];
    for(const item of combined) if(!unique.some(existing=>existing.url===item.url)) unique.push(item);
    if(unique.length) { results=unique.slice(0,20); engine="Live general and country sources"; }
  }
  if(type === "org") {
    try { const openAlexResults = await fetchOpenAlexOrganisations(q); if(openAlexResults.length) { results = openAlexResults; engine = "OpenAlex Organisations"; } } catch(_) {}
  }
  try { const searxResults = await fetchSearxng(providerQuery); if(searxResults.length) results = searxResults; } catch(_) {}
  if(!results || results.length===0) {
    try {
      const categoryQuery = domains.length ? " ("+domains.map(domain=>"site:"+domain).join(" OR ")+")" : "";
      results = await fetchGoogleHtml(type === "org" ? q+" policy analysis research institute organisation"+categoryQuery : type === "all" ? q+countryText+" climate emissions adaptation policy solutions problems "+countryRestriction+" -chatgpt -pinterest -facebook" : providerQuery+countryRestriction); engine = "Google Search";
    } catch(_) {}
  }
  if(!results || results.length===0) {
    try {
      const categoryQuery = domains.length ? " ("+domains.map(domain=>"site:"+domain).join(" OR ")+")" : "";
      const enhancedQuery = type === "org" ? q+" (policy analysis OR research organisation OR research institute)" : q;
      results = await fetchBingHtml(type === "all" ? q+countryText+" climate emissions adaptation policy solutions problems "+countryRestriction+" -chatgpt -pinterest -facebook" : enhancedQuery+categoryQuery+countryRestriction); engine = "Bing Search";
    } catch(error) { throw error; }
  }
  const value = {results,engine};
  liveCache.set(key,{time:Date.now(),value});
  if(liveCache.size>100) liveCache.delete(liveCache.keys().next().value);
  return value;
}

const un = ["un.org","ohchr.org","unicef.org","who.int","unhcr.org","undp.org","unep.org","unesco.org","unwomen.org","wfp.org","fao.org","imf.org","worldbank.org","icj-cij.org","unodc.org","ilo.org","wipo.int","iaea.org","ipcc.ch","digitallibrary.un.org","unfccc.int","greenclimate.fund","un.org"];
const igo = ["europa.eu","nato.int","oecd.org","au.int","asean.org","oas.org","worldtradeorg.org","wto.org","icc-cpi.int","coe.int","osce.org","arableague.org"];
const ngo = ["icrc.org","ifrc.org","amnesty.org","hrw.org","msf.org","oxfam.org","savethechildren.org","crisisgroup.org","transparency.org","greenpeace.org","wwf.org","freedomhouse.org","rsf.org","cpj.org","article19.org","cfr.org","chathamhouse.org","sipri.org"];
const news = ["apnews.com","reuters.com","bbc.com","bbc.co.uk","aljazeera.com","cnn.com","nytimes.com","washingtonpost.com","theguardian.com","france24.com","dw.com","haaretz.com","timesofisrael.com","ynetnews.com","jerusalempost.com","israelnationalnews.com","npr.org","abcnews.go.com","cbsnews.com","nbcnews.com","pbs.org","voanews.com","thelocal.com","axios.com","politico.com","foreignpolicy.com","time.com","economist.com","bloomberg.com","guardian.co.uk","independent.co.uk","telegraph.co.uk","skynews.com"];
const organisations = ["carnegieendowment.org","brookings.edu","rand.org","foreignaffairs.com","chathamhouse.org","cfr.org","crisisgroup.org","sipri.org","icj-cij.org","icc-cpi.int","stimson.org","csis.org","atlanticcouncil.org","pewresearch.org","cato.org","heritage.org","ecfr.eu","ispi.org","wilsoncenter.org","cgdev.org","unidir.org","giga-hamburg.de","kcl.ac.uk","refugeesinternational.org","middleeastmonitor.com","mondoweiss.net","iranintl.com","mei.edu","iiss.org","kasis.or.kr","cfr.org"];

const countries = {
  "United States":["state.gov","usun.usmission.gov","whitehouse.gov"],
  "United Kingdom":["gov.uk"], "India":["gov.in","mea.gov.in","nic.in"],
  "China":["gov.cn","fmprc.gov.cn","mfa.gov.cn"], "Russia":["mid.ru","kremlin.ru","government.ru"],
  "France":["gouv.fr","diplomatie.gouv.fr"], "Germany":["bundesregierung.de","auswaertiges-amt.de"],
  "Japan":["go.jp","mofa.go.jp"], "Brazil":["gov.br"], "Australia":["gov.au","dfat.gov.au"],
  "Canada":["gc.ca","canada.ca"], "Malaysia":["gov.my","kln.gov.my"], "Indonesia":["go.id","kemlu.go.id"],
  "Israel":["gov.il","mfa.gov.il","idf.il","gisha.org"], "Iran":["gov.ir","mfa.gov.ir","president.ir"],
  "Singapore":["gov.sg","mfa.gov.sg","nea.gov.sg","mti.gov.sg","pub.gov.sg","nccs.gov.sg","momentum.gov.sg"]
};

function hostMatches(host, domains) {
  host = host.replace(/^www\./, "");
  return domains.some(domain => host === domain || host.endsWith("." + domain));
}

function classify(host) {
  host = host.replace(/^www\./, "");
  if (hostMatches(host, un)) return "un";
  if (hostMatches(host, igo)) return "igo";
  if (hostMatches(host, ngo)) return "ngo";
  if (hostMatches(host, news)) return "news";
  if (hostMatches(host, organisations)) return "org";
  if (/(^|\.)(gov|gob|gouv|govt|go)(\.[a-z]{2,3})?$|\.gc\.ca$|\.bund\.de$|\.bundesregierung\.de$/.test(host)) return "gov";
  if (Object.values(countries).some(domains => hostMatches(host, domains))) return "gov";
  return null;
}

function sendJson(response, status, value) {
  response.writeHead(status, {"Content-Type":"application/json; charset=utf-8", "Cache-Control":"no-store"});
  response.end(JSON.stringify(value));
}

function serveFile(response, pathname) {
  const safePath = pathname === "/" ? "/index.html" : pathname;
  const filePath = path.resolve(root, "." + safePath);
  if (!filePath.startsWith(root + path.sep)) return sendJson(response, 403, {error:"Forbidden"});
  fs.readFile(filePath, (error, data) => {
    if (error) return sendJson(response, 404, {error:"Not found"});
    const types = {".html":"text/html",".js":"text/javascript",".css":"text/css",".json":"application/json",".png":"image/png",".jpg":"image/jpeg",".svg":"image/svg+xml"};
    response.writeHead(200, {"Content-Type":(types[path.extname(filePath)] || "application/octet-stream")});
    response.end(data);
  });
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, "http://localhost");
  if (url.pathname === "/api/status") {
    sendJson(response, 200, {engine:"SearXNG with Bing Search fallback", configured:searxngUrl, publicDiscovery:"https://searx.space/data/instances.json", cacheMinutes:5, aiConfigured:Boolean(process.env.AI_API_KEY && process.env.AI_API_URL)});
    return;
  }
  if (url.pathname === "/api/answer" && request.method === "POST") {
    let body = "";
    request.on("data", chunk => { body += chunk; if(body.length > 100000) request.destroy(); });
    request.on("end", async () => {
      try {
        const payload = JSON.parse(body || "{}");
        const question = String(payload.question || "").trim().slice(0,1000);
        const sources = Array.isArray(payload.sources) ? payload.sources.slice(0,12) : [];
        if(!question) return sendJson(response,400,{error:"Question is required"});
        const country = String(payload.country || "").trim();
        const countryLens = country ? " First explain the general issue and general evidence. Then provide a separate section titled 'Selected country position: "+country+"'. In that section include only evidence from an official "+country+" source. Explain what "+country+" has done, proposed solutions, and challenges or problems it faces only where the sources state them. If a category lacks evidence, say it could not be verified rather than guessing." : "";
        const evidenceParts = [];
        for(let sourceIndex=0; sourceIndex<sources.length; sourceIndex++) {
          const source=sources[sourceIndex];
          let pageText="";
          try {
            const pageResponse=await fetch(source.url,{headers:{"User-Agent":"Mozilla/5.0 Delegate Research","Accept":"text/html,application/xhtml+xml"},signal:AbortSignal.timeout(9000)});
            if(pageResponse.ok) {
              const html=await pageResponse.text();
              const metaMatch=html.match(/<meta[^>]+(?:name|property)=?["']?(?:description|og:description)["']?[^>]+content=["']([^"']{35,1000})["']/i);
              const paragraphs=[...html.matchAll(/<(?:p|blockquote)[^>]*>([\s\S]*?<\/(?:p|blockquote)>)/gi)].slice(0,12).map(match=>match[1].replace(/<[^>]+>/g," ")).join(" ");
              pageText=(metaMatch?.[1]||paragraphs).replace(/&nbsp;/gi," ").replace(/&amp;/gi,"&").replace(/&quot;/gi,'"').replace(/&#39;/gi,"'").replace(/\s+/g," ").trim().slice(0,1800);
            }
          } catch(_) {}
          evidenceParts.push(`[${sourceIndex+1}] ${source.title||source.host||"Source"}\nURL: ${source.url||""}\nSource type: ${source.type||"Verified source"}\nSearch excerpt: ${source.snippet||"No excerpt"}\nPage evidence: ${pageText||"Not extracted; use only the search excerpt and source title"}`);
        }
        const evidence=evidenceParts.join("\n\n");
        const countryQuotationRule = country ? " Include two clearly separated supporting quotations: one general, institutional or news quotation for the issue, and one official quotation from "+country+" if an official source is present. Label each as general evidence or "+country+" official position. If no official "+country+" quotation is available, say that directly and do not invent one." : " Include one or two short supporting quotations from the most relevant institutional sources, and label the source and type clearly.";

        if(!process.env.AI_API_KEY || !process.env.AI_API_URL) {
          try {
            const prompt = "You are Delegate's MUN research writer. Produce a full, well-written and useful answer that looks like a natural encyclopedia-style overview, not a bullet list or a short snippet. Use several substantial paragraphs, including small explanatory sentences, medium analytical sentences and some longer diplomatic analysis. Begin with a direct answer to the exact question. Then explain the issue, its legal or policy context, the major positions, relevant facts, caveats and possible delegate implications. Use only the supplied verified sources: UN, government, official news, intergovernmental organisations and reputable NGOs or research organisations. Do not invent facts, citations, statistics or quotations. Use numbered citations such as [1], [2] and [3] immediately after the claims they support. Clearly distinguish official government positions from independent analysis. If sources disagree, explain the disagreement rather than forcing consensus. If the evidence is incomplete, say exactly what it does not establish. Use exactly this response structure: Overall: several substantial paragraphs explaining the issue, general facts, major positions and relevance. Selected country viewpoint: explain the selected country's official position only from official country sources. Country statistics: report verified figures about the topic and country only if the sources provide them; otherwise write 'Not verified in these sources'. Country solutions: list or explain actions and proposals only if the sources support them; otherwise write 'Not verified in these sources'. Country problems: explain documented challenges or problems only if the sources support them; otherwise write 'Not verified in these sources'. Supporting quotations: separate general evidence from the selected country's official position, and cite each with its source number. Do not copy headlines or placeholder text. Keep the answer detailed enough for a delegate to use in a position paper or speech, while remaining neutral and readable. First explain the issue and general evidence. Then explain the selected country viewpoint separately. Do not use Markdown asterisks, hashtag headings or chat-style formatting.\n\nQuestion: "+question+"\nCountry position lens: "+(country||"No country selected")+"."+countryLens+""+countryQuotationRule+"\n\nVerified sources:\n"+evidence;
            const aiResponse = await fetch("https://text.pollinations.ai/"+encodeURIComponent(prompt+"\n\nAfter the overview, include a separate short section called 'Supporting quotations'. Give one short quotation or exact summary from general verified evidence [source number], and, if a source from the selected country is available, one short quotation or exact summary of that country's official position [source number]. If no official country source is available, state that explicitly. Do not fabricate quotation marks or wording."),{headers:{"User-Agent":"Delegate-Research","Accept":"text/plain"},signal:AbortSignal.timeout(25000)});
            if(aiResponse.ok) {
              let answer = (await aiResponse.text()).trim();
              if(answer.length>120) {
                if(!/(Overall|Selected country viewpoint|Country statistics|Country solutions|Country problems|Supporting quotations)\s*:/i.test(answer)) {
                  answer="Overall: "+answer+"\n\nSelected country viewpoint: "+(country ? "Not verified in these sources." : "Not needed for a general overview.")+"\n\nCountry statistics: Not verified in these sources.\n\nCountry solutions: Not verified in these sources.\n\nCountry problems: Not verified in these sources.\n\nSupporting quotations: Review the numbered verified sources below.";
                }
                return sendJson(response,200,{answer,evidenceMode:"AI grounded in provided sources"});
              }
            }
          } catch(_) {}
        }

        if(process.env.AI_API_KEY && process.env.AI_API_URL) {
          const aiResponse = await fetch(process.env.AI_API_URL,{method:"POST",headers:{"Content-Type":"application/json","Authorization":"Bearer "+process.env.AI_API_KEY},body:JSON.stringify({model:process.env.AI_MODEL||undefined,messages:[{role:"system",content:"You are Delegate's MUN research writer. Produce a complete, readable overview in several substantial paragraphs. Begin with a direct answer, then explain context, relevant positions, facts, differences, caveats and delegate implications. Use only supplied verified sources and numbered citations. Do not invent facts or citations. Distinguish official positions from independent analysis. Keep every paragraph useful for committee preparation. First explain the issue itself, the legal or policy context, and general verified evidence. Only after that explain the selected country's official position. If no country-specific official source is supplied, say that no verified country viewpoint could be established. Do not use Markdown asterisks or hashtag headings. Write clean paragraphs with a single quotation pair when useful."},{role:"user",content:"Question: "+question+"\n\nReturn the answer using exactly these headings: Overall, Selected country viewpoint, Country statistics, Country solutions, Country problems, Supporting quotations. Under each heading, write useful paragraphs. If no verified evidence exists for a heading, write 'Not verified in these sources.' Do not discuss the country in the Overall section.\n\nVerified sources:\n"+evidence}],temperature:0.2})});
          if(aiResponse.ok) {
            const data = await aiResponse.json();
            let answer = data.choices?.[0]?.message?.content || data.output_text || data.response;
            if(answer) {
              if(!/(Overall|Selected country viewpoint|Country statistics|Country solutions|Country problems|Supporting quotations)\s*:/i.test(answer)) {
                answer="Overall: "+answer+"\n\nSelected country viewpoint: "+(country ? "Not verified in these sources." : "Not needed for a general overview.")+"\n\nCountry statistics: Not verified in these sources.\n\nCountry solutions: Not verified in these sources.\n\nCountry problems: Not verified in these sources.\n\nSupporting quotations: Review the numbered verified sources below.";
              }
              return sendJson(response,200,{answer,evidenceMode:"AI grounded in provided sources"});
            }
          }
        }

        const cacheKey=JSON.stringify([question,country,sources.map(source=>source.url)]);
        const cachedAnswer=answerCache.get(cacheKey);
        if(cachedAnswer && Date.now()-cachedAnswer.time<10*60*1000) {
          return sendJson(response,200,{answer:cachedAnswer.answer,evidenceMode:"Source-grounded summary"});
        }

        const stop = new Set(["the","a","an","and","or","for","from","that","with","about","what","which","this","how","does","would","could","should","they","have","been","were"]);
        const terms = question.toLowerCase().replace(/[^a-z0-9]+/g," ").split(/\s+/).filter(word=>word.length>3&&!stop.has(word));
        const cleanSentences = [];

        for(let sourceIndex=0; sourceIndex<sources.length; sourceIndex++) {
          const source = sources[sourceIndex];
          let text = "";
          try {
            const pageResponse = await fetch(source.url,{headers:{"User-Agent":"Mozilla/5.0 Delegate Research","Accept":"text/html,application/xhtml+xml"},signal:AbortSignal.timeout(9000)});
            if(pageResponse.ok) {
              const html = await pageResponse.text();
              const metaMatch = html.match(/<meta[^>]+(?:name|property)=?["']?(?:description|og:description)["']?[^>]+content=["']([^"']{35,500})["']/i) || html.match(/<meta[^>]+content=["']([^"']{35,500})["'][^>]+(?:name|property)=?["']?(?:description|og:description)/i);
              const articleParagraphs = [...html.matchAll(/<(?:p|blockquote)[^>]*>([\s\S]*?<\/(?:p|blockquote)>)/gi)].map(match=>match[1].replace(/<[^>]+>/g," ")).join(" ");
              const metaText = metaMatch ? metaMatch[1] : "";
              const cleanPage = (metaText || articleParagraphs).replace(/&nbsp;/gi," ").replace(/&amp;/gi,"&").replace(/&#39;/gi,"'").replace(/&quot;/gi,'"').replace(/\s+/g," ").trim();
              const isNoisy = /donate now|open the main menu|more languages|trending |subscribe|cookie/i.test(cleanPage);
              text = isNoisy ? "" : cleanPage;
            }
          } catch(_) {}
          if(!text) text = String(source.snippet||source.title||"");

          const sentences = text.match(/[^.!?]{35,260}[.!?]+/g)||[];
          sentences.forEach(sentence=>{
            const clean = sentence.replace(/\s+/g," ").trim();
            if(clean.length<35 || clean.length>260) return;
            const lower = clean.toLowerCase();
            if(/donate now|open the main menu|more languages|would you like to read|trending |menu|sign in|subscribe|cookie/.test(lower)) return;
            const score = terms.reduce((total,term)=>total+(lower.includes(term)?3:0),0);
            if(score>0) cleanSentences.push({text:clean,n:sourceIndex+1,url:source.url,title:source.title||source.host,score});
          });
        }

        if(cleanSentences.length===0) {
          sources.forEach((source,sourceIndex)=>{
            const text=String(source.snippet||source.title||"").replace(/<[^>]+>/g," ").replace(/\s+/g," ").trim();
            if(text.length>25) cleanSentences.push({text,n:sourceIndex+1,url:source.url,title:source.title||source.host,score:1});
          });
        }

        cleanSentences.sort((a,b)=>b.score-a.score);
        const chosen=[];
        cleanSentences.forEach(item=>{
          if(chosen.length>=6) return;
          const sameSourceCount = chosen.filter(existing=>existing.n===item.n).length;
          if(sameSourceCount>=2) return;
          if(!chosen.some(existing=>existing.text===item.text)) chosen.push(item);
        });

        const sections=[];
        const overall=chosen.slice(0,5);
        if(overall.length){
          const first=overall[0], second=overall[1], third=overall[2], fourth=overall[3];
          let overallText=first.text+' ['+first.n+']';
          if(second) overallText+=' The available sources also indicate that '+second.text.charAt(0).toLowerCase()+second.text.slice(1)+' ['+second.n+']';
          if(third) overallText+=' In addition, '+third.text.charAt(0).toLowerCase()+third.text.slice(1)+' ['+third.n+']';
          if(fourth) overallText+=' Taken together, these findings provide the broader context for committee discussions, although the exact scope and official wording should be checked on the linked pages. ['+fourth.n+']';
          sections.push("Overall: "+overallText);
        } else {
          sections.push("Overall: Not verified in these sources.");
        }

        const countrySources = country ? sources.map((source,index)=>({source,index})).filter(item=>{const host=(item.source.host||"").toLowerCase();const title=(item.source.title||"").toLowerCase();return host && (hostMatches(host,countries[country]||[])||title.toLowerCase().includes(country.toLowerCase()));}) : [];
        const countryItems = countrySources.map(item=>chosen.find(evidence=>evidence.n===item.index+1)).filter(Boolean);
        sections.push("Selected country viewpoint: "+(country && countryItems.length ? countryItems.map(item=>item.text+' ['+item.n+']').join(" ") : country ? "Not verified in these sources." : "Not needed for a general overview."));

        const countryChosen = countryItems.length ? countryItems : chosen;
        const numericEvidence=countryChosen.filter(item=>/\b[0-9]+(?:\.|,)?[0-9]*\b|percent|%|million|billion|tonnes|gigatonnes|co2|ghg|emissions|megawatt|kilowatt/i.test(item.text));
        sections.push("Country statistics: "+(country && numericEvidence.length ? numericEvidence.map(item=>item.text+' ['+item.n+']').join(" ") : country ? "Not verified in these sources." : "Not needed for a general overview."));
        const solutionEvidence=countryChosen.filter(item=>/\b(policy|plan|action|programme|proposal|fund|target|adapt|mitigat|agreement|measure|initiative|solution|strategy|framework|roadmap|reduce|invest|programme|net zero|solar|water|energy|transport|grid|carbon tax|pricing)\b/i.test(item.text));
        sections.push("Country solutions: "+(country && solutionEvidence.length ? solutionEvidence.map(item=>item.text+' ['+item.n+']').join(" ") : country ? "Not verified in these sources." : "Not needed for a general overview."));
        const problemEvidence=countryChosen.filter(item=>/\b(problem|challenge|risk|barrier|gap|crisis|lack|shortage|concern|obstacle|dispute|vulnerab|sea-level|heat|flood|drought|water|energy|cost|constraint|delay|adaptation|exposure)\b/i.test(item.text));
        sections.push("Country problems: "+(country && problemEvidence.length ? problemEvidence.map(item=>item.text+' ['+item.n+']').join(" ") : country ? "Not verified in these sources." : "Not needed for a general overview."));

        const generalQuote=chosen[0];
        const countryQuote=countryItems[0];
        sections.push("Supporting quotations: "+(generalQuote ? "General evidence: "+generalQuote.text+' ['+generalQuote.n+']' : "General evidence: Not verified in these sources.")+(country ? (countryQuote ? " Country official position: "+countryQuote.text+' ['+countryQuote.n+']' : " Country official position: Not verified in these sources.") : ""));
        const detailedAnswer=sections.join("\n\n");
        answerCache.set(cacheKey,{time:Date.now(),answer:detailedAnswer});
        if(answerCache.size>200) answerCache.delete(answerCache.keys().next().value);
        sendJson(response,200,{answer:detailedAnswer,evidenceMode:"Source-grounded summary"});
      } catch(error) {
        sendJson(response,502,{error:"Could not compose an answer",detail:error.message});
      }
    });
    return;
  }
  if (url.pathname === "/api/search") {
    const q = (url.searchParams.get("q") || "").trim();
    const type = url.searchParams.get("type") || "all";
    const country = url.searchParams.get("country") || "";
    if (!q) return sendJson(response, 400, {error:"Search query is required"});

    let domains = type === "un" ? un : type === "igo" ? igo : type === "ngo" ? ngo : type === "news" ? news : type === "org" ? organisations : [];
    if (country && countries[country]) domains = countries[country];

    try {
      const live = await fetchLiveResults(q,type,country);
      const liveResults = live.results;
      const stop = new Set(["the","a","an","of","and","or","for","to","in","on","is","are","with","about","from","what","how","why"]);
      const terms = q.toLowerCase().split(/[^a-z0-9]+/).filter(word => word.length>2 && !stop.has(word));
      const results = liveResults.flatMap(result => {
        let host = "";
        try { host = new URL(result.url).hostname.replace(/^www\./, ""); } catch (_) { return []; }
        const category = result.type || classify(host);
        if (!category) return [];
        const searchable = ((result.title || "")+" "+(result.content || "")+" "+host).toLowerCase();
        if (type === "all" && terms.length && !terms.some(term => searchable.includes(term))) {
          if (host !== "doi.org" && host !== "eprints.utm.my" && host !== "ukm.my" && host !== "psasir.upm.edu.my") return [];
        }
        if (type !== "all" && type !== "gov" && category !== type) return [];
        if (type === "gov" && category !== "gov") return [];
        if (country && type === "gov" && !hostMatches(host, countries[country] || [])) return [];
        if (type === "news" && !hostMatches(host, news)) return [];
        if (domains.length && type !== "all" && type !== "gov" && type !== "news" && type !== "org" && !hostMatches(host, domains) && category !== type) return [];
        return [{title:result.title || host, url:result.url, snippet:result.content || "", host, type:category}];
      }).slice(0, 20);
      if(results.length) {
        sendJson(response, 200, {results, engine:live.engine});
      } else {
        sendJson(response, 200, {results:[], engine:live.engine});
      }
    } catch (error) {
      sendJson(response, 200, {results:[], engine:"Live search unavailable"});
    }
    return;
  }
  serveFile(response, url.pathname);
});

server.listen(port, () => console.log("Delegate running at http://localhost:" + port));
