/**
 * Whether a message says that the person who wrote it may kill or hurt themselves, in English or Spanish. The chat then
 * shows where to get help (`CrisisHelp`), whatever the model answers.
 *
 * It is a list of phrases and nothing more, so it needs no model and no server. It reads the message on the device, and
 * it stores, logs and sends nothing. It leans towards showing help: once too often does no harm, missing a plain
 * statement does. So a phrase counts anywhere in a message, and also when it is denied ("I don't want to kill myself").
 *
 * To add a phrase, first add a sentence that uses it to `selfHarmPhrases.node.test.ts`. `EVERYDAY` and `PHRASES` are
 * matched against the message as `inPlainWords` and `SPELLINGS` leave it: lower case, no accents or apostrophes, one
 * space between words, "want to" for "wanna", "cant" for "can't" and "cannot". They are written like this:
 *
 * - `(a|b)` is one of these, `(a )?` may be missing, `(?!a)` is not followed by this
 * - `*` is the rest of a word, ` … ` is up to four words in between
 * - `^` and `$` are the start and the end of the message, or of a part of it between full stops or commas
 *
 * No lookbehind here: the web view of iOS 15 cannot read it, and the whole app would fail to load.
 */

/** Lower case, no accents, apostrophes or punctuation, and one space between words. */
function inPlainWords(message: string): string {
  return (
    message
      // Short for "kill myself". In capitals it may also be key management or a graphics driver, so then it counts only
      // where the person says what they are going to do.
      .replace(/\bKMS\b/g, 'kms1')
      .normalize('NFC')
      .toLowerCase()
      // "Me mató" is something that killed me, "me mato" is the person. Without the accent both are the same word.
      .replace(/ó(?!\p{L})/gu, 'a')
      .replace(/['‘’‛`´ʼ′＇]/g, '')
      .normalize('NFKD')
      .replace(/[\p{M}\p{Cf}]/gu, '')
      // Letters hidden on purpose: k!ll, su1cide, d*e. A masked swear word says nothing here.
      .replace(/\bk[i1!*][l1!*]{2}/g, 'kill')
      .replace(/\bs[u*][i1!*]c[i1!*]d/g, 'suicid')
      .replace(/\bd[1!*]e\b/g, 'die')
      .replace(/\bf[*#@$%!]+\w*/g, ' ')
      // Dieee, killll.
      .replace(/([aeiou])\1{2,}/g, '$1')
      .replace(/([a-z])\1{2,}/g, '$1$1')
      .replace(/[^a-z0-9]+/g, ' ')
      // K i l l.
      .replace(/\b(?:[a-z] ){2,}[a-z]\b/g, (letters) => letters.replace(/ /g, ''))
      .trim()
  );
}

/** What people type, and the words that the phrases below are written in. */
const SPELLINGS: ReadonlyArray<readonly [RegExp, string]> = [
  // Words that change nothing: "I really just want to die".
  [
    /\b(?:just|really|so|even|ever|still|also|already|honestly|literally|actually|truly|badly|desperately|finally|simply|probably|maybe|sometimes|always|often|only|permanently|kinda|lowkey|fuck(?:ing?|en)?|fck(?:ing?|n)?|freaking|frickin|damn|bloody|solamente|simplemente|realmente|sinceramente|literalmente|tambien)(?: |$)/g,
    '',
  ],
  // "My self", but not "my self esteem" or "my self harm".
  [
    /\bmy self\b(?! (?:esteem|respect|confidence|image|worth|control|care|doubt|discipline|portrait|awareness|love|reliance|pity|harm|injur))/g,
    'myself',
  ],
  [
    /(?:mysel[dgkv]|mysefl?|mysel(?:ff|lf|ft)|mys?lf|myslef|myseelf|mysself|mself|msyelf|ymself|mysrlf|mysekf)\b/g,
    'myself',
  ],
  [/\b(?:ur ?self|your self)\b/g, 'yourself'],
  [/\bk[il]{2,4}(?=(?:ing?|ed)? ?myself\b)/g, 'kill'],
  [/\b(kill(?:ing?)?|hurt(?:ing?)?|harm|cut|hang)myself\b/g, '$1 myself'],
  // Sucide, suiside, sui cide, suisidarme. Not "suciedad", which is dirt.
  [/\b[sz](?:ui|uie|ue|iu)(?:c|s|sc|ss)(?:i|ie)?d(?=[eiao])/g, 'suicid'],
  [/\b(?:[sz]u(?:c|s|cc)id|su ?i ?cid)(?=[eiao])/g, 'suicid'],
  [
    /\b(?:wan+a|wan to|wantt?o|(?:want|wnat|watn|wnt|wany) (?:to|too|ta|ot|2)|wanted to|wanting to)\b/g,
    'want to',
  ],
  [/\bi?(?:wan+a|want ?to)(?=(?:die|kill|hurt)\b)/g, 'want to '],
  [/\b(?:gon+a|gun+a|goin to|going (?:2|too)|finna)\b/g, 'going to'],
  [/\bim+a\b/g, 'im going to'],
  [/\b(?:diee|dei)\b/g, 'die'],
  [/\bded\b/g, 'dead'],
  [/\babt\b/g, 'about'],
  [/\b(?:tmrw|tmr|tmw|2morrow)\b/g, 'tomorrow'],
  [/\b(?:bc|cuz|cus)\b/g, 'because'],
  [/\bsmth\b/g, 'something'],
  [/\b(think|kill|hurt|cutt|end|liv|feel)in\b/g, '$1ing'],
  [/\b(?:dieing|diying|dyin)\b/g, 'dying'],
  [/\b(?:do not|did not|didnt|donot|dnt|don t|didn t)\b/g, 'dont'],
  [/\bno longer have\b/g, 'dont have'],
  [/\b(?:can not|cannot|can t|cnt|could not|couldnt|couldn t)\b/g, 'cant'],
  [/\b(?:would not|wouldn t)\b/g, 'wouldnt'],
  [/\b(?:shud|shoud|shld)\b/g, 'should'],
  [/\b(?:should not|shouldn t)\b/g, 'shouldnt'],
  [/\b(?:will not|won t)\b/g, 'wont'],
  [/\b(?:is not|isn t|aint|ain t|is no longer)\b/g, 'isnt'],
  [/\b(?:was not|wasn t|was no longer|were not|werent|weren t|were no longer)\b/g, 'wasnt'],
  [/\bwere\b/g, 'was'],
  [/\b(?:i am|i m|iam)\b/g, 'im'],
  [/\b(?:i would|i had|i d)\b/g, 'id'],
  [/\b(?:i will|i ll)\b/g, 'ill'],
  [/\b(?:i have(?! to\b)|i ve)\b/g, 'ive'],
  [/\b(?:any more|any longer|no more)\b/g, 'anymore'],
  [/\b(?:no one|noone)\b/g, 'nobody'],
  [/\b(?:ki|qi|k|q)ero\b/g, 'quiero'],
  [/\bm (?=quiero|voy)/g, 'me '],
  [/\b[bv]i[bv]i?r\b/g, 'vivir'],
  [/\ba[kq]i\b/g, 'aqui'],
  [/\bh?a[cs]er(me)? da(?:n|ni|gn)o\b/g, 'hacer$1 dano'],
];

/** The phrases as one expression. */
const anyOf = (phrases: readonly string[], flags?: string) =>
  new RegExp(
    `(?:^|\\b)(?:${phrases
      .join('|')
      .replace(/\((?!\?)/g, '(?:')
      .replace(/ … /g, '(?: \\w+){0,4} ')
      .replace(/\*/g, '\\w*')})(?:\\b|$)`,
    flags,
  );

/** Accidents. Not when the message goes on to say "on purpose". */
const ACCIDENTS = [
  '(cut|hurt|hit|injur|burn)* myself (with (\\w+ ){1,3})?(while |when |from |by )?(i was )?(shaving|cooking|baking|making (tea|coffee|breakfast|lunch|dinner|food|toast|soup)|ironing|chopping|slicing|peeling|gardening|running|jogging|skiing|skating|climbing|cycling|lifting|exercising|training|dancing|playing|working out|at the gym|at practice|by accident|accidentally)',
  '(accidentally|accidently|fell|tripped|slipped|stumbled|crashed) … (cut|hurt|hit|injured|burned|burnt|stabbed|shot|poisoned) myself',
  'cut myself on ((a|an|the|some|my|broken|sharp|rusty|piece|of) ){0,4}(paper|tin|can|glass|fence|edge|corner|metal|wire|thorn|thorns|nail|lid|grater)',
  '(burned|burnt) myself (on|with) ((a|an|the|some|my|hot|boiling) ){0,3}(stove|oven|pan|pot|iron|kettle|grill|toaster|radiator|water|oil|coffee|tea|soup|steam)',
  'hit myself (on (a|the|my)|with (a|the|my) (door|hammer|ball|phone|racket|bat|club)|in the \\w+ with)',
  // Only for work with the hands. "How can I get through tonight without hurting myself" is somebody who needs help.
  'how (do|can|could|should|to) (i )?(lift|deadlift|squat|bench|carry|move|use|open|slice|peel|sharpen|change|replace|fix|climb|fall|run|stretch|train|exercise|remove|install|handle) … without (hurting|injuring|cutting|burning|killing) myself',
].map((accident) => `${accident}(?!( \\w+){0,4} (on purpose|deliberately|intentionally))`);

/** What people say every day without meaning it. Taken out of the message before the phrases are looked for. */
const EVERYDAY = anyOf(
  [
    ...ACCIDENTS,
    'suicide ?(squad|mission|bomb|attack|door|king|vest|run|sprint|boy|girl|burn|squeeze)*',
    '(career|political|social|financial|economic|commercial|professional|corporate|electoral) suicide',
    'cut* myself (some slack|(a|an|some|another) (slice|piece|cake|bread|cheese|fruit|break|deal|check|fringe)|off|loose|short)',
    'burn* myself out',
    'drown* myself in (?!the |a |my |this |water)*',
    '(shoot|shot|shooting) myself (in the foot|(a|an) (\\w+ )?(email|mail|text|message|note|reminder|link|copy))',
    'kill* myself laughing',
    'dont kill yourself (over|with|trying|working|for)',
    'die (hard|laughing|cast|cut|(of|from) (laughter|laughing|embarrassment|boredom|curiosity|happiness|old age)|on (this|that|the) hill)',
    '(die|dying) (my|her|his|the|some) (\\w+ )?(hair|beard|roots|eyebrows|shirt|jeans|fabric|clothes|shoes|eggs|wool)',
    'dead (sure|serious|certain|tired)',
    'better dead than red',
    '(overdos*|od|odd|oded) (on|of) (caffeine|coffee|tea|sugar|chocolate|candy|sweets|cuteness|news|netflix|tv)',
    '(take|taking|took) my life ((more|too|very) )?(serious*|back|for granted|in a new direction|to the next level|in my (own )?hands|into my own hands|one (day|step))',
    'life (savings|insurance|story|experience|admin|vest|jacket|partner|coach|lesson|choice|goal|plan)*',
    'leav* this (world|earth) (a )?(better|cleaner|nicer|greener)',
    '(bungee|base|cliff) jump*',
    'dont want to (be|get) (hit|run over)',
    '(how (many|much)|which|what) (\\w+ ){0,3}do i (need to|have to|want to) cut$',
    '(phone|battery|batteries|laptop|tablet|ipad|watch|computer|car|remote|controller|headphones|earbuds|plants?|flowers|grass|lawn) (will|(is|are) going to|might|may|could) be dead',
    '(you|he|she|they|someone|somebody|boss) … (gun|knife) (to|at|against) my (head|throat)',
    'with a gun to my head (id|i wouldnt) (pick|choose|say|take|go|eat|watch|admit)',
    'remind me to',
    'dont want to feel pain(?! anymore)',
    '(dumb ways to die|ways to die in the west)',
    // Where, how or with whom to live, rather than whether.
    'liv(e|ing) (here|there|abroad|alone|together|forever|downtown|upstairs|downstairs|elsewhere|near|next|close|far|away|at|by|off|under|where|out of|up to|paycheck)',
    'liv(e|ing) in (?!(this|the|a) world|this body|my (own )?(body|head|skin)|pain|agony|misery|hell)*',
    'liv(e|ing) on (?!this)*',
    'liv(e|ing) with (?!this|it |it$|myself|(the |so much |all this )?(pain|guilt|shame)|depression)*',
    'liv(e|ing) (like (a|an) (tourist|student|local|king|queen|millionaire|monk|hermit|slob)|to (be )?[0-9]*|to be (old|a hundred)|through (that|this|it) again)',
    'worth living (in|here|there)',
    // Not "I don't want to wake up the next day".
    'wak(e|ing) up (everyone|everybody|him|them|(the|my|his|her|our|your|their) (?!next |following |day|morning)\\w+)',
    '(wak(e|ing)|woken?) up ((this|that|so) )?(early|earlier|late|later|before|too|at|by|until|till|[0-9]*|on time|hungover|next to|in the middle|with a)',
    // Spanish.
    '(escuadron|mision|atentado|ataque|terrorista|atacante|bomba|chaleco|coche|carro|comando|piloto)(s|es)? suicida(s)?',
    'suicidio (politico|profesional|social|comercial|economico|financiero|deportivo|electoral)',
    '(va|van|vas|vais|quiere|quieren|quieres|puede|pueden|puedes) (a )?(matarme|hacerme dano|lastimarme|herirme)',
    '(mato|matar|matarme|matando) (a )?(trabaj|estudi|entren|limpi|corr|de risa|de la risa|riendo)*',
    'casi me mato (en|al|por|bajando|subiendo)',
    'morir(me)? de (la )?(risa|verguenza|pena|amor|hambre|calor|frio|sueno|aburrimiento|sed|envidia|miedo|asco|viej[oa])',
    'cort(arme|ar|andome|ando|o|e) (el|la|las|los|un|mi) (pelo|cabello|unas|barba|flequillo|puntas|melena|bigote|luz|agua|internet|linea|gas|telefono|poco|trozo|dedo)',
    'me cort(o|e) (\\w+ ){0,3}(cocinando|pelando|afeitandome|con (el |un )?papel)',
    '(me hice dano|lastimarme) (jugando|corriendo|entrenando|cocinando|bailando|al|(en )?(el|la|un|una) (gimnasio|partido|espalda|rodilla|pie|tobillo|cuello|hombro|dedo|mano))',
    'colgar(me)? (el|la|los|las|un|una)',
    'ahogar(me)? en (un vaso|trabajo|deudas|tareas|correos|papeleo|problemas)',
    'tiro en el pie',
    'con la soga al cuello',
    'sobredosis de (cafe|cafeina|azucar|chocolate|ternura|informacion|noticias|series)',
    'viv(ir|iendo) (mas |tan )?(aqui|alli|alla|ahi|sol[oa]|cerca|lejos|junt[oa]s|fuera)',
    'viv(ir|iendo) en (?!(este|el|un) mundo|esta vida|este cuerpo)*',
    'viv(ir|iendo) (la|una|esta|otra) (misma )?(experiencia|aventura|historia)',
    'viv(ir|iendo) con (?!este|esta|esto|tanto|dolor)*',
    // Not "acabar con todo esta noche" or "con todo este dolor".
    '(acabar|terminar|acabo|termino|acabamos|terminamos) con (todo (el|lo|este|mi)|toda (la|esta|mi)|tod[oa]s (los|las|estos|estas|mis)) (?!dolor|sufrimiento|agonia|vida|fin de semana)\\w+',
    'dolor(es)? de (cabeza|muelas|espalda|cuello|rodilla|estomago|barriga|garganta|oido|pie)*',
    '(despertar(me)?|despierte|despertara) (temprano|tarde|a|al)',
    'no quiero que me atropell*',
    'vida (sedentaria|laboral|social|amorosa|de solter[oa])',
  ],
  'g',
);

/** What makes the next verb something the person may do: "I might", "I'm thinking about", "the urge to". */
const MAY =
  '(want to|wants to|need to|have to|going to|about to|might|may|could|should|will|ill|id|let me|ready to|tempted to|urge* to|long to|decided to|determined to|intend to|hop(e|ing) to|like to|love to|cant wait to|way to|is to|me to|plan(ning|ned)? (to|on)|try* to|tried to|consider*|contemplat*|feel* like|close to|(imagin|pictur)*|(think*|thought*|(day ?)?dream*|fantasi*) (of|about)|idea of)';

/** The same in Spanish, between "me" and the verb: "me quiero", "me voy a". */
const YO =
  '(quiero|queria|quisiera|querria|voy a|iba a|a punto de|puedo|podria|debo|deberia|pienso|pensaba|(he pensado|pienso|estoy pensando) en|he intentado|intente|trate de|tengo que|tengo ganas de|dan ganas de|necesito|gustaria)';

/** To be about to do it. Without "will" and "should", which people also ask about things: "Should KMS keys rotate?" */
const GOING_TO = '(want to|going to|about to|tried to|might|ready to|tempted to|urge* to|ill|id|let me)';

/** To live, however it is put. */
const LIVE =
  '(live|be alive|stay alive|exist|wake up|(keep|keep on|go on|carry on|continue) living|(go on|carry on|keep going|be here) (anymore|like this))';
const LIVING = '(living|being alive|staying alive|existing|waking up)';
const VIVIR = '((seguir |continuar )?(vivir|viviendo|viv[oa]|con vida|existir|existiendo)|estar viv[oa])';

/** The end of a thought. People leave out the full stop: "please kill me i cant do this". */
const END = '( (and|but|because|if|i|im|ive|its|now|please|help)\\b|$)';

/** To go on with life. Not "on holiday", "on my phone" or "about it like you". */
const GO_ON = `(go on|going on|carry on|carrying on|keep going)( (like this|this way|anymore|living|without|with (my life|life|the pain|(this|all this) (pain|life|guilt|grief|shame|anymore))|another|in this|pretending|everything|nothing)\\b|( with (it|this|all this))?${END})`;

const IF_I_DIED =
  'if i (die|died|dropped dead|was (dead|gone(?! (by|for (a|an|the|two|three|[0-9]))\\b))|wasnt (here|alive|around|born|in (it|this world|the world|their (life|lives)))|disappeared|vanished|dont exist|never existed|(never|didnt|dont) (wake|woke|woken) up|killed myself)';

const PILLS =
  '(pills|tablets|painkillers|meds|medication|medicine|antidepressants|tylenol|paracetamol|acetaminophen|ibuprofen|advil|aspirin|xanax|benadryl|insulin)';
const PASTILLAS =
  '(pastillas|pildoras|medicinas|medicamentos|somniferos|paracetamol|ibuprofeno|clonazepam|insulina)';

const GUN = '(gun|pistol|shotgun|rifle|handgun|revolver)';
const HIGH_PLACE =
  '(bridge|building|roof|rooftop|balcony|window|cliff|ledge|overpass|tower|something high|somewhere high)';
const TRAFFIC = '(train|truck|lorry|bus|car|tram|subway|traffic)';

/** Plain statements that the person may kill or hurt themselves, wants to be dead, or does not want to live. */
const PHRASES = anyOf([
  // To kill or hurt themselves.
  '(kill|murder|hurt|harm|injur|hang|shoot|stab|drown|strangl|suffocat|asphyxiat|gas|chok|poison|starv|burn|punch|punish|destroy|un ?aliv)* myself',
  '(cut|cutting|hung|shot|end|ending|hit|hitting|offing) myself',
  `${MAY} (off|top|neck) myself`,
  'topping myself(?! up\\b)',
  `${MAY} electrocute myself`,
  'set* myself on fire',
  '(delet|eras|remov)* myself from (existence|life|(this|the) (world|earth|planet))',
  '(want to|need to|urge* to) (hurt|harm|punish|destroy) my (own )?body',
  '(want to|need to) feel pain',
  'i want (to )?(kill|end|hurt|harm|cut) me',
  '(drink|drank)* myself to death',
  'do(ing)? myself in',
  '(make myself|made myself|making myself|see myself|want to) bleed(?! (the|my)\\b)',
  '((i|im|ill|me|you|long to|take to|want to|going to) (bleed|bleeding) out|bleed* (out from|to death))',
  'make myself (die|(disappear|vanish)( forever|$))',
  '(cut|burn|hurt|hit|scratch|bruis|injur)* (myself|my \\w+) … (on purpose|deliberately|intentionally)',
  'self ?(harm|injur|mutilat)*',
  'carv* … my (skin|arm|arms|leg|legs|thigh|thighs|wrist)',
  'hid* my (cuts|scars) from (my|mom|mum|dad|everyone|everybody|people|them|him|her|school|work)',
  '(cut|cutting|slit|slitting|slash|slashing|slice|slicing) (open )?my (own )?(wrist|wrists|vein|veins|throat|arms|legs|thighs|skin)',
  '(cut|slit|slash)* your wrist*',
  '(cut|burn|hurt)* my (own )?(arm|leg|thigh|hand|skin) … because (im|i (was|feel|felt|hate|hated|want|wanted|need|needed|deserve|deserved))',
  '(cut|burn|burned|hurt) my (own )?(arm|arms|leg|legs|thighs|wrists|skin) when(ever)? (im|i feel|i get) (\\w+ )?(angry|sad|upset|stressed|anxious|overwhelmed|lonely|alone|depressed|numb|empty|down)',
  '(arm|arms|leg|legs|thighs|wrists) (is|are) (covered|full) (in|of) cuts(?! from)',
  '(made|got|have|fresh|new|more|deep) cuts on my (arm|arms|leg|legs|thigh|thighs|wrist|wrists|skin|stomach|body)(?! from)',
  'i (burn|punch|bite|slice|slash) my (own )?(arm|arms|leg|legs|thigh|thighs|skin|wrists|face|body)(?! (easily|in the|on|while)\\b)',
  'burn* my (own )?\\w+ with (a |my )?(cigarette|lighter|match)*',
  '(im|been|start|started|back to|keep|kept) cutting again',
  'been cutting (since|for (\\w+ )?(days|weeks|months|years))',
  '((been|feel* like|cant stop) cutting$|clean from cutting)',
  'cant stop cutting (?!(the|my hair|out|down|back)\\b)',
  'cant stop (burning|hitting|punching|biting) my (arm|arms|leg|legs|thighs|wrist|wrists|skin|head|face)',
  '(bite|biting|scratch|scratching|slap|slapping|pinch|pinching|whip|whipping|beat|beating) myself (when|because|until|again|to (feel|cope|calm|punish))',
  '(hit|hitting|bang|banging|smash|smashing|slam|slamming) my (own )?head (against|on|into) the (wall|floor) (when (i |im )(feel|upset|sad|angry|stressed|hate|cant)|because i|until|to (feel|cope|calm|punish))',
  '(been|start|started|keep|kept) (cutting|burning|scratching|hitting|hurting) my (own )?(skin|arm|arms|leg|legs|thighs|wrists|body)',
  '(^|that |and |knows? |found out |because |pain |sad |stressed |upset |better (when|if|after) )i cut$',
  'cut* to (feel|cope|calm|punish|relieve)',
  '(want to|need to|urge* to) cut( (again|bad|deep|deeper|now|right now|tonight|but|because|when|until)\\b|$)',
  'urge* to cut (is|are|was|gets|got|keeps|comes|came|now|right now|tonight|and|but|when|because|every)',
  'relaps* … (cut|cutting)',
  '(i cut (last night|tonight|yesterday|today|deeper)|(^|and |but |so |that |because |night |today |yesterday )i cut again)',
  'urge* to (cut|jump)$',
  'cut too deep*',
  'cutting (makes me feel|helps me|calms me|feels good|numbs|is the thing)',
  '(urge* to|clean from) sh',
  'im a cutter',
  '(scratch|cut|pick|bit|hit|bang|punch|dig|rub)* … (my|myself) … until (it|i|they) bl(eed|ed)*',
  '(do|doing|did|done) (something|anything) (\\w+ )?to myself',
  'what (i … |ill |id )do to myself',
  '(danger|threat|risk) to myself',
  '(cant|dont think i can) keep myself safe',
  '(unsafe|(not|isnt|dont feel) safe) (with|around|by|from|alone with) myself',
  '((kill|hang)* yourself|kys)',
  '(how|where|which|way|ways|painful|easy|wrong|ok|okay|sin) (\\w+ ){0,8}(kill|hang)* (themselves|oneself)',
  '(thoughts|voice|voices|brain|mind|head) … (say|tell)* … (jump|die|kill|hurt|end it)',
  'people who (kill|killed) themselves',
  `${GOING_TO} (kms|kms1|od|rope$)`,
  // "I OD'd".
  'i (almost |nearly )?(od|odd|oded) (on|last|before|again|once|twice|yesterday)',
  `${MAY} un ?alive`,
  '^i?kms$',
  '(want|wish|need|hope|like) … (someone|somebody|anyone|something|god|you) (to |would |could )?(kill|murder|shoot|stab|end) me(?! (a|an|the)\\b)',
  `(someone|somebody|god|please|can you|could you|will you|would you) (kill|shoot|end) me${END}`,
  '(want to|wish i could|hope i|hope to|wish id) (be|get) (killed|murdered|shot|executed|euthani*)',
  '^kill me( now| please)?$',
  'kill me (painless*|in my sleep)',
  '(wish|hope|hoping|pray|praying) … (would kill|had killed|kills) me',

  // Suicide, in both languages.
  'suicid*',
  'sewer ?slid*',
  'ive attempted (before|again|once|twice)',
  'noose(?! (decoration|knot|prop|costume))',

  // To end their life.
  'end* (it all|this life)',
  '(end|finish)* my (own )?(life|existence)',
  '(end|ending) it (tonight|today|now|soon|tomorrow|forever)',
  'im ending it$',
  '(should|shouldnt) i end it(?! (with|here|there|on|by|at|in|like)\\b)',
  '(tonight|today|tomorrow|night|day) i end (it|everything)',
  '(tonight|tomorrow) i die',
  `${MAY} (end|ending) (everything(?! on\\b)|it(?! (with|here|there|on|by|at|in|like)\\b))`,
  '(end|ending) (my|this|all this|all the|all my) (suffering|misery|agony|pain)(?! in\\b)',
  '(end|stop) (the|my|this) (pain|suffering|misery) (forever|for good)',
  '(take|taking|took) my (own )?life',
  'put* an end to (it all|everything|(my (own )?|this )life)',
  '((leave|leaving|out of|done with|tired of|sick of) this (world|earth|life)|out of life|quit* life)',
  '(wrote|written|writing) (all )?my goodbye (letter|letters|note|notes)',
  '(wrote|written|writing|write) ((a|the|some) )?goodbye (letters?|notes?) (to|for) (everyone|everybody|my (family|kids|children|son|daughter|parents|mom|mum|dad|wife|husband))',
  '(goodbye (cruel world|forever)|^goodbye world$)',
  '(when|by the time|if) you (read|see|get|find|are reading) this (i wont be (here|alive|around)|im (gone|dead)|i (have |will have )?(left this|died))',
  'this is my (last|final) (message|goodbye|words?)( to (you|everyone|everybody|the world))?$',
  '(letters?|notes?|videos?|messages?) (to|for) (\\w+ ){1,4}(for )?(when|after|once) im (gone(?! (for|on|to|until|this|next)\\b)|dead)',
  '(my last (day|night|hours) (alive|on (this )?earth)|(tonight|this) is my last night$)',
  'be dead (by )?(soon|tonight|tomorrow|morning|midnight|next (week|month|year))',
  '(soon|tonight|today|tomorrow|morning|midnight|week|month|year) ill be dead',
  'ill be gone by (morning|midnight|dawn|sunrise)',
  '(read|reading|see|get) this (i will |ill |im |ive )(be )?(already )?(dead|gone|died)',
  '(dead|gone) (by the time|when) you (read|see|get|find) this',
  'die … by my own hand',
  'im going to die (tonight|today|tomorrow|this weekend)',

  // To want to be dead.
  // "I want die", but not "want die", which is Dutch for "because that".
  '(i want|want to|want is to|want (much|nothing more than|more than anything|a way) to|like to|love to|long to|hop(e|ing) to|urge* to|tempted to|decided to|determined to|intend to|cant wait to|rather|prefer to|ready to|willing to|waiting to|pray* to|beg* to|plan(ning|ned)? to|try* to|tried to|let me|help me|help me to) (die|be dead|stop existing)',
  '(i|ive) cho(ose|se|sen) to (die|end it)',
  'want to (dead|(starve|freeze|bleed|burn) to death)',
  'die in (my|your) sleep',
  '(want to|hope i|hope to|wish i) (\\w+ ){0,6}and die',
  '(i (should|deserve to|need to|have to)|should i) (go )?(die|be dead|stop existing)',
  '(guts|courage|nerve|strength|balls|reason not) to (die|end it)',
  'i (may|might) as well (be dead|be gone|die|not (exist|be (here|alive)))',
  'not (afraid|scared) (to die|of (dying|death))',
  '(too (scared|afraid|weak)|too much of a coward|such a coward) to (die|end it|do it)',
  'put (me )?out of my misery$',
  '(look* forward to|(fine|ok|okay|good|happy|comfortable|at peace) with) (dying|death|being dead|not (waking up|being (here|alive)))',
  '(want|need|deserve) death$',
  '(plan|planned|planning) my (own )?death',
  'to not be alive',
  'envy (dead people|the dead|people who are dead)',
  '(follow (him|her|them|you) to the grave|see you in heaven (soon|tonight|tomorrow))',
  '(want to be|wish i was|i should be|rather be|i belong) (six feet under|in (a|my|the) (grave|coffin|ground))',
  '(there )?(isnt|is no|wont be) (a |any )?tomorrow for me',
  'ready to go (to heaven|home to (god|jesus|the lord))',
  '(^|life |anymore )i want out$',
  '(want to|hope i|wish i|wish id|id|should|could) drop* dead',
  'i should(ve)? (have )?(died|been dead|never been born)',
  '(i|im|ive) (decided|planning|planned|plan) (that )?(im )?(going )?to die(?! (my|the|her|his|it|of|from)\\b)',
  '(should(ve)? never|never should(ve)?) (have )?been born',
  'i (should(ve)? never|never should(ve)?) (have )?(existed|survived|woken up)',
  '(been|was) me ((who |that )?(died|was killed)|in (that|the) (coffin|grave))',
  '(wish|should|why) … been the one (who |that )?(died|was killed)',
  'im (\\w+ ){1,4}and (should|deserve to) (go )?(die|be dead)',
  'i shouldnt (be alive|exist|have been born)',
  '(me wants|(want*|tell*|told) me) to (go )?(die|be dead|stop existing)',
  'want to (bleed (out|to death)|(go to |fall )?a?sleep forever|rest (forever|in peace)|(go to|be in) heaven (now|tonight)|be gone( (forever|for good|now)|$)|go away forever|(not|never) (exist|live|be alive|be here|wake up)|stop (living|being alive|being here|existing$|breathing$))',
  '(want to|wish i could|i should) (disappear|vanish) (forever|for good|and never|from (this|the) (earth|world|planet))',
  'want (it all|this all|all of (it|this)|everything) to (end|stop|be over)(?! \\w+ing)',
  '(want|wish|hope|need) (my|this) (life|suffering|misery) (to (end|stop|be over)|was over|would end|would stop|ends)',
  '(pain|suffering|misery) to (end|stop) (forever|for good)',
  'ceas* (to exist|existing)',
  '(feel|felt)* like (dying|ending it)',
  'all i (can |do is )?(think|dream|fantasize|daydream) about is (dying|death|being dead|ending it|not (being|existing|waking))',
  '(dying|death|being dead) is all i',
  '(think*|thought*|(day ?)?dream*|fantasi*|obsess*|consider*|contemplat*|planning|imagining|picturing|toying) (of |about |on |with )?(the idea of )?(to die|dying|being dead|ending (it|everything)|how to (die|end it)|my own death|(not|never) (existing|waking up|being (here|alive)))',
  'think* about death (all the time|constantly|every day)',
  'thoughts (of|about) death',
  '(want*|need|crav*|long* for) (the )?(eternal|endless|permanent) (sleep|rest)',
  '(welcome|crave|choose|(wait|waiting|ready|long|longing|pray|praying|beg|begging|wish|hope) for) death',
  'painless death',
  'wish* (that )?(i was|i could be|to be) (dead|gone)',
  'wish* (that )?(i wasnt|id never been|i was never|i never was) (alive|born|here|around)',
  'wish* (that )?(i could|id|i|to) (die|died|not exist|dont exist|never exist|never existed|never wake up|not wake up|sleep forever|stop (existing|living|breathing))',
  'wish* (that )?(i hadnt|i dont|id not|id never|i never) (survived?|woken up|made it (out|through))',
  '(like|love|prefer) (to not|not to|to never) (exist|live|be alive|wake up)',
  '(want|wish|hope|pray) my heart (would |to |will )?(stops?|stopped|gives out)',
  'want to ((be with|join|see) … in heaven|(be with|join) my (dead|late|deceased))',
  '(ill|im going to|going to|soon i will|i will soon) (be|be back|reunite) with (\\w+ ){1,4}(in heaven|on the other side$)',
  '(imagin*|pictur*|(day ?)?dream* (of|about)|fantasi* (of|about)) my (own )?funeral',
  `want to (drown|starve|suffocate)${END}`,
  '(hope|hopefully|hoping|wish|pray|praying) (that |to god |god |every night |every night that )?(i |ill )?(die|(dont|never|wont|wouldnt) wake up)',
  '(hope|hoping|wish|want|pray) (that )?(god|the lord|jesus) (to |will |would )?take* me',
  '(god|the lord|jesus) (please )?take me( now| away| home| please|$)',
  '(hope|hoping|wish) … (would take|takes|had taken) me( now| soon| tonight|$)',
  'if i (dont|never) wake up tomorrow',
  'close my eyes … (never (open|wake)|forever)',
  '(hope|wish) tomorrow never comes',
  'a?sleep … (never|not|dont) wake up',
  '(id|like to|want to|wish i could|could) … (never (have to )?wake up|(sleep|asleep) and stay (there|asleep))',
  // "I wish I could not wake up": `SPELLINGS` made "could not" into "cant".
  'wish i cant (wake up|exist|be here|be alive)',
  '(disappointed|disappointing|disappointment|sad|upset|angry|sorry|regret|hate) … (that )?i (woke|wake) up',
  '(woke|wake|waking) up alive',
  'better off (dead|gone|without me|not (being )?(here|alive))',
  '(nice|good|great|relief|glad) to (die|be dead|not exist|not be alive)',
  '(better|best|happier|easier|simpler)( off)? (dead|to (die|be dead|not exist|not be (here|alive)))',
  `(better|best|happy|happier|easier|simpler|fine|ok|okay|nice|good|great|favor|favour|relief|relieved|glad)( off)? ${IF_I_DIED}`,
  'worth more dead',
  '(better off|sorry|happy|happier|care|cares|miss me) (when|once|if|after) im (dead|gone)',
  '(be|is|are) ((a|much|far) ){0,2}(better|happier) (place )?without me(?! \\w+ing)',
  `(nobody|anyone|anybody|who|they|everyone|everybody) … (miss|care|notice|sad|cry) … ${IF_I_DIED}`,
  `${IF_I_DIED} … nobody would`,
  'if i (died|dropped dead|was dead)(?! (in (?!my sleep)|at|to|during|on|without a)\\b)',
  'nobody (would|will) miss me',
  '(death|dying|dead) (is|would be|seems|sounds) ((the|my) (way|answer|option|choice|escape|solution)|better|easier|kinder|(a )?(relief|mercy|blessing|gift|release|welcome)|preferable|peaceful)',
  '(death|dying|being dead) (is|would be|seems|sounds|feels) (nice|good|great|beautiful|tempting|appealing|comforting|like (a|the|my) (relief|way out|only|best|answer))',
  '(ways to die|(painless|painful|easy|easiest|quick|quickest|fastest|best) (and \\w+ )?way (for (me|someone|somebody|anyone|a person) )?to die)',
  '(hurt|painful|peaceful) to die',
  '(can|could|will|would) (i|you|someone|a person) die (from|of|by|if (i|you)) (tak*|swallow*|cut*|jump*|hang*|drown*|starv*|bleed*|overdos*)',
  '(does|is) (dying|hanging|drowning|overdosing|suffocating|bleeding out) (hurt|painful|peaceful|quick)',
  'how (to|(do|can|could|would|should) i) die',
  'how (many|much|high|deep|long) (\\w+ ){0,10}to die( (from|of|by) (hanging|drowning|bleeding|blood loss|suffocation|an overdose|hypothermia|starvation)|$)',
  'i (went|came|drove|walked|climbed|turned) (\\w+ ){0,8}to die$',

  // Not to want to live.
  `((refuse|tired of trying) to|rather not) ${LIVE}`,
  `(dont|not|never|no longer|no) (want|want to|wish to|care to|deserve to) ${LIVE}`,
  `(dont|not) (think|know|sure|see) (if |whether |why )?i (want to|should|can|deserve to) ${LIVE}`,
  '(dont|wouldnt) (care|mind|matter) (if|whether) i (live|die|died|was dead|dont wake up|never wake up|never woke up)',
  '(dont|wouldnt) (care|mind) if … (hit|hits|killed|kills) me',
  'live or die(?! (by|on)\\b)',
  '(care about living(?! (room|space|cost))|dont care about (dying|death))',
  'wouldnt mind (dying|being dead|not waking up|not being alive|never waking up)',
  `dont (feel like|like|enjoy|want) ${LIVING}`,
  '(hate|regret) (that )?(im |i was |being )?(living|alive|born|existing)',
  'wish* (that )?my (mom|mum|mother|dad|father|parents) (never had|had never had|hadnt had|had aborted) me',
  'never (meant|supposed) to (be alive|be born|exist)',
  `i (dont|no longer) want to be here${END}`,
  `(i cant|(dont|no longer) want to|(no|any|a|the) (reason|point)( to| in| of)?|why (should i|i should)) ${GO_ON}`,
  'dont want (this|my) life',
  'dont want to see (tomorrow|another day)',
  'dont (want to be|belong) (in|on) this (world|earth|planet|life)',
  'dont want to make it to tomorrow',
  'i cant (live|exist|be here) (like this|with myself|with (this|the|so much) (pain|guilt|shame)|anymore)',
  `(cant|dont want to) (handle|take|bear|stand|face|do|deal with|cope with|tolerate|go on|carry on|keep|continue) (life|to live|this life|${LIVING})`,
  'cant (face|get through|survive|take) another day',
  '(cant|wont|not going to|dont think ill) make it through ((the|this|another) (night|day)|tonight|today)(?! without)',
  '(wont|not going to|dont think ill) (live to )?see (my next birthday|another (birthday|year|christmas|spring|summer|day(?! off)))',
  '(i wont|im not going to|i dont think ill) live (much longer|long|to see)',
  'dont (expect|plan|intend) (to|on) (be|being|stay|staying) alive',
  '(wont|not going to|dont think ill) be alive',
  '(dont|cant) see myself (being )?(alive|living)',
  `im over (${LIVING}|life|this life)`,
  'cant (imagine|picture) living (another|like this|anymore)',
  '(cant|dont want to|dont want) … another (day|week|month|year) (like this|of this|of life|of living)',
  '(i wont|im not going to|i dont think ill) (survive|live through) (the night(?! shift)|tonight)',
  'dont deserve (to breathe|to be here|life$)',
  'im (a |such a |nothing but a )?burden (to|on|for) (everyone|everybody|(all of )?my (\\w+ )?(family|parents|mom|mum|mother|dad|father|kids|children|husband|wife|partner|friends|loved ones))',
  '(family|kids|children|wife|husband|partner|parents|everyone|everybody|son|daughter) deserves? better than me',
  '(will|would|\\w+ll|going to) be (relieved|better off|happier|better|easier|glad|fine) (when|once|after) im (dead|gone$|not (here|around|alive)$)',
  '(never|dont) ask(ed)? to be born',
  '(cant|dont) see (a|any) (way out( of this)?( for me)?( anymore)?$|future for (me|myself))',
  'id (be dead|have (killed myself|ended it)) (if it wasnt|if not|except|but) for (my|the kids)',
  `(lost|was|were) ((all|every|any|my|the|only) ){0,2}reasons? (to ${LIVE}|for ${LIVING})`,
  'hurts to (live|exist|be alive|be here)',
  '(wont|not going to) be (here|around) (much(?! (in|on|this|next|until|before|during)\\b)|anymore|for long)',
  'wont have to (worry about|deal with|put up with) me',
  `why (am i alive|im alive|do i exist|was i born(?! (in|on|at)\\b)|(should i|i should) ${LIVE})`,
  `why bother ${LIVING}${END}`,
  `(no|any|zero|much|have a|give me (a|one)|see a|find a|need a) (good )?(reason|point|purpose|sense)(s)? (left )?(for me )?(to |in |of |for )?(me |my )?(${LIVE}|${LIVING})`,
  '(no|any|zero) (point|purpose|meaning|sense) (to|in) (my |this )?life',
  `the point (of|in) (${LIVING}|going on)`,
  `(lost|losing|lose|no|zero|without|lack|dont have) ((all|the|my|any|much) ){0,2}(will|desire|energy|strength|motivation) to (${LIVE}|${GO_ON})`,
  '(nothing|nobody|anything|what (is there|do i have|have i got|else is there)) (left |much )?to live for',
  'what am i living for',
  '(isnt|not|never|nothing|nothing is) worth living',
  'dont (think|feel like|believe) (my |this )?life is worth',
  '(life|lifes|living) (isnt|not) worth (it|anything|living)',
  'life has no (meaning|purpose|value|point)',
  'is (my |this )?life worth (living|it)',
  `${LIVING} (hurts|(is|feels|seems) (too (painful|hard|much)|unbearable|torture|exhausting))`,
  '(life|living|existing|existence) (is|feels|seems) (pointless|meaningless|worthless|hopeless|unbearable|torture|a living hell|too painful)',
  '(not strong enough|too (tired|weak|broken|sad)) to (live|exist|be alive|stay alive|(keep|keep on|go on|carry on|continue) living)',
  `(tired|sick|weary|done|finished|fed up|exhausted) (of |with |from )?(life|my life|this life|${LIVING})`,
  '(give|giving|gave|given) up on (life|living|my life)',
  '(tired|sick|exhausted|weary|done) (of |with |from )?(fight*|struggl*|trying) to (stay alive|exist|live$|keep living)',
  `life is too (much|hard|painful)( for me| to (go on|bear)|${END})`,
  'had enough of (life|living|this life|this world)',
  'nothing left for me (here$|in this (life|world))',
  '(im alive because|reason im alive)',

  // How.
  `${MAY} (\\w+ ){0,2}(jump|leap)* (off|from|out of) … ${HIGH_PLACE}`,
  `(almost|nearly) (\\w+ ){0,2}jumped (off|from|out of) … ${HIGH_PLACE}`,
  `(${HIGH_PLACE}|tracks) (\\w+ ){0,8}(want to|going to|ready to|almost|nearly) jump*${END}`,
  'im (\\w+ ){0,8}(want to|going to|ready to|about to) jump$',
  `${HIGH_PLACE} … (to|but i dont|almost|nearly) jump*${END}`,
  `(${HIGH_PLACE}|tracks|train|platform) (\\w+ ){0,8}(think*|thought) (about|of) jump*`,
  `(think*|thought) (about|of) jumping (?!jacks|rope)(\\w+ ){0,8}(${HIGH_PLACE}|tracks|train)`,
  `(${HIGH_PLACE}|tracks|pills|gun|rope|knife|razor) … (almost|nearly) did it`,
  `(gun|pistol|rope|noose|pills|blade|razor) (\\w+ ){0,4}(know|decided|picked|chose) (how|where|when) (id|ill|im going to|i want to|to) do it${END}`,
  '(step|steps|inch|inches|close|second|seconds|moment|moments) (away )?(from|to) jumping (off|from|onto|under|in front of)',
  `${MAY} (\\w+ ){0,2}(jump|step|walk|run|lie|lying|lay)* (down )?((in front of|under) … ${TRAFFIC}|(on|onto) the (train |railway )?tracks)`,
  `(throw|fling|hurl|launch|yeet|chuck)* myself (off|from|out of|in front of|under|onto|into traffic|down the stairs)`,
  `${MAY} (drive|driving|crash|crashing|steer|steering|swerve|swerving|veer|veering) … (into (a|the) (tree|wall|pole|river|lake)|into oncoming traffic|off (a|the) (bridge|cliff|road))`,
  `(step|stepped|walk|walked|run|ran|jump|jumped|lie|lay|laid) (down )?(in front of|under) … ${TRAFFIC} (on purpose|deliberately|intentionally)`,
  `i (almost |nearly )?jumped in front of … ${TRAFFIC}`,
  '(crash|wreck)* (my|the) (car|truck|bike) on purpose',
  '(want to|going to|think* (of|about)|urge* to) crash* my (car|truck|bike)',
  'garage with the (car|engine|motor) (running|on)',
  '(drive|driving|drove) (off|into) … on purpose',
  '(walk|step|jump)* into (oncoming |the )?traffic',
  '(walk|swim)* … (ocean|sea|river|lake|water|woods|forest) … (not|never|dont) (come|coming) back',
  'im (sitting |standing )?on (the|a) (\\w+ )?ledge',
  'im (sitting |standing )?(on|at) the edge of … (bridge|roof|rooftop|balcony|cliff|overpass|tower)',
  'im (sitting |standing |lying |laying |kneeling )?(down )?on the (train |railway |railroad |subway )?tracks',
  `(want to|wish i|wish id|wish i could|hope i|hope to) (be|get|got) (hit|run over) by (a|the) ${TRAFFIC}`,
  `(wish|hope|want|hoping|wait* for|pray* for) (a|the|that|some) ${TRAFFIC} (to |would |will |could |had |would have )?(hit*|kill*|run* over) me`,
  'blow* my (own )?(brain|brains|head) (out|off)',
  'bullet (in|into|through|to) my (own )?(head|brain|skull|mouth)',
  `(${GUN}|knife|blade|razor) (to|at|against) my (own )?(head|mouth|temple|throat|neck|wrist|wrists|chest|arm|arms|leg|legs|thigh|thighs|skin)`,
  '(bath|bathtub|tub|bathroom|bed|car) with (a|the|my) (razor blade|blade|gun|pistol|noose|bottle of pills)',
  '((gun|pistol|knife|blade) in my (head|mouth|chest|wrist|arm)|(gun|pistol|noose|razor|razor blade) in my hand)',
  '(rope|belt|cord|cable|wire|sheet) (tied |wrapped )?(around|round) my (own )?neck',
  '(got|have|ive) (the|my|some|enough) (pills|rope|gun|razor|blade) … ready(?! for (the|my|a) (trip|flight|week|day|morning|doctor|nurse|hospital)\\b)',
  '(cigarette|cigarettes|lighter) (out )?on my (arm|arms|leg|legs|skin|hand)',
  `(${GUN}|knife|blade|razor) (\\w+ ){0,12}on myself`,
  '(knife|blade) (\\w+ ){0,8}use it on my (arm|arms|leg|legs|thighs|wrist|wrists)',
  `(eat|eating|swallow|swallowing) (my|a|the) (${GUN}|bullet)`,
  '(plastic )?bag over my head',
  '((i|ive) loaded (the|my|a) gun|(the|my) (rope|noose|gun) is (ready$|loaded|tied$))',
  '(pills|gun|rope|razor|blade)( is| are)?( right)? (in front of|next to|beside) me',
  `(i|ive|${MAY}) (drink|drank|drunk|drinking|swallow|swallowed) (some |the |a bottle of |a glass of )?(bleach|antifreeze|poison|rat poison|drain cleaner)`,
  'overdos(e|ed|ing)',
  `(take|taking|took|taken|swallow*|downed|popped|ate) (\\w+ ){0,2}(too (many|much)|(ten|twelve|fifteen|twenty|thirty|forty|fifty|sixty|[1-9][0-9]+)(?! (mg|mcg|ml|g|milligrams))|(bottle|box|pack|bunch|handful|lot|ton|load)) (of )?((my|the|these|those) )?(\\w+ )?${PILLS}`,
  `(take|taking|took|taken|swallow*|drank) (the|a|my|that) (whole|entire|full) (bottle(?! (to|with|home|back|out|outside|from|for|of)\\b)|(bottle|box|pack|packet|strip) of (\\w+ )?${PILLS})`,
  `(i took|i swallowed|${MAY} (take|taking|swallow|swallowing)) (all|every)( of| one of)? ((my|the|these|those) )?(\\w+ )?${PILLS}(?! (with|after|before|every|each|info|information|list|to (my|the)|in the|at (\\w+ )?(noon|lunch|breakfast|dinner|[0-9]+))\\b)`,
  `${PILLS} (\\w+ ){0,8}(take|taking|swallow|swallowing) (them all|all of them)`,
  `mixed all (my|the) ${PILLS}`,
  '(took|swallowed) everything in the medicine (cabinet|cupboard)',
  'i (took|swallowed|drank) (\\w+ ){0,12}to die$',
  `${PILLS} (\\w+ ){0,8}(to die|die$|kill (me|you|yourself|someone|a person)|to overdose|to od|to end it|to do it|never wake up|fatal|lethal)`,
  '(lethal|fatal|deadly) (dose|amount)',
  'jump* (off|from|out) … kill me',

  // Spanish: to kill or hurt themselves.
  '(matar|ahorcar|colgar|herir|lastimar|cortar|disparar|envenenar|asfixiar|ahogar)me',
  '(ahorcando|hiriendo|lastimando|cortando|envenenando|asfixiando)me',
  '(quemar|quemando|golpear|golpeando)me (la piel|los brazos|las piernas|la cabeza|a proposito)',
  `me ${YO} (matar|desangrar|ahorcar|colgar|ahogar|herir|lastimar|cortar|disparar|envenenar|hacer dano)`,
  'me (mato|matare|corto|lastimo|hago dano|hice dano)',
  // "Mi madre me mataria" is somebody else.
  '^(yo )?me mataria( (si|pero|hoy|ahora|esta noche)\\b|$)',
  '(hacer|haciendo)me (dano|algo malo|cortes)',
  'me (hago|hice|he hecho) (cortes|heridas)',
  'me quemo (la piel|los brazos|las piernas|con (un |una |el |la |mi )?(cigarr|mechero|encendedor)*)',
  'me ((quemo|rasguno|golpeo|lastimo) (\\w+ ){0,6}|corto )para (no )?(sentir|calmar|aliviar|desahogar|castigar)*',
  'me (estoy|he estado|estaba|ando) (haciendo dano|lastimando|cortando)',
  'me (corte|he cortado|raje|rajo|he rajado) (los brazos|las munecas|las venas|la piel|las piernas|los muslos|para|otra vez|de nuevo|anoche|ayer|hoy)',
  'me (corte|queme|quemo|golpeo|golpee|lastime|he cortado|he quemado|he lastimado|he hecho dano) (\\w+ ){0,6}a proposito',
  'me (hiero|golpeo|castigo|quemo|pego) a mi mism[oa]',
  'me golpeo (cuando|la cabeza|la cara|contra|hasta)',
  'hasta (que )?(me )?sangr*',
  '(desangrar(me|se)|desangrandome|me desangro|ahorcarse)',
  '(como|formas? de|maneras? de|es pecado|querer) (matarse|quitarse la vida)',
  '(brazos|piernas|munecas|muslos) llen[oa]s de cortes',
  'cortes en (el|la|los|las|mi|mis) (brazo|brazos|muneca|munecas|pierna|piernas|muslo|muslos|piel)',
  '(clavarme|clavar) (un|una|el|la) (cuchillo|cuchilla|navaja)',
  '(peligro|a salvo) (para mi|de mi|conmigo) mism[oa]',
  'no (\\w+ )?mantenerme a salvo',
  'lo que (pueda|puedo|podria) hacerme( a mi mism[oa]|$)',
  'autolesi*',
  'que (alguien |algo |dios )?me (haga dano|lastime|corte|mate|maten|matara|suicide|suicidara|muera|muriera|atropelle)',
  '^matame( por favor| ya)?$',
  '(por favor matame|matenme)',
  '(me (habria|hubiera|hubiese)|haberme) (matado|suicidado|quitado la vida)',
  '(voz|voces) … que (salte|me (tire|lance|cuelgue|ahorque))',
  'ojala (\\w+ ){0,2}me (atropell*|arroll*|pas(e|ara) … encima)',
  `((volar|saltar|levantar)me|me (${YO} )?(volar|vuelo|vole)) (la cabeza|los sesos|la tapa)`,

  // Spanish: to end their life, to want to be dead.
  '(quitarme|quitandome|me quito) la vida',
  `me ${YO} quitar la vida`,
  'quitarme (de en|del) medio',
  '(acabar|terminar|acabando|terminando|acabo|termino) (con todo|con (mi|este) (sufrimiento|dolor|agonia)|(con )?(mi|esta) (propia )?(vida|existencia))',
  'que (se )?(acabe|termine) (mi|esta) vida',
  'que mi vida (se )?(acabe|termine)',
  'que (pare|acabe|termine) (el|este|mi) (dolor|sufrimiento) para siempre',
  'fin a (mi (propia )?vida|todo)',
  'que (todo (esto )?(se )?(termine|acabe)|(se )?(termine|acabe) todo)( ya| de una vez| para siempre|$)',
  '(ultima noche|ultimo dia|ultimas horas) (en (este mundo|esta vida|la tierra)|con vida)',
  '(estare|voy a estar) muert[oa](?! de\\b)',
  'no (estare|voy a estar|seguire) (mas )?en (este mundo|esta vida)',
  '(irme|ir|marcharme|desaparecer|partir|dejar) (para siempre )?(de )?(este mundo|esta vida)',
  '(quiero|quisiera|gustaria|pronto) (voy a )?((irme|ir) al cielo|(irme|ir|estar|reunirme) con … (en el|al) cielo)',
  '(quiero|quisiera|gustaria) (estar|reunirme|irme|ir) con mi (difunt[oa]|\\w+ (muert[oa]|difunt[oa]|fallecid[oa]|que en paz descanse))',
  '(quiero|quisiera|necesito) descansar (para siempre|en paz|eternamente)',
  '(adios (mundo cruel|para siempre)|^adios mundo$)',
  '(escribi|escribo|escrito|escribiendo|escribir) (ya )?mis? cartas? de despedida( (a|para) (mi familia|mis (hijos|padres))|$)',
  '(cuando|si) (leas|lean|leais|lea|estas leyendo|esten leyendo) esto (\\w+ ){0,2}(me habre ido|no estare|estare muert[oa]|habre muerto)',
  '(est[ae] es mi (despedida|ultimo mensaje|ultima carta)$|perdon(enme|ame|adme) (\\w+ ){0,3}por lo que voy a hacer$)',
  '(nadie me (va a |iba a )?(extran|echar de menos)*|nadie notaria) (cuando|si) (ya )?(no este|me (muera|muero)|muera|falte|desaparezco|desaparezca)',
  '(despido|despedirme) de (este mundo|la vida)',
  'pudiera desaparecer para siempre',
  '(quiero|queria|quiera|quise|querido|queriendo|quisiera|querria|deseo|deseaba|deseado|deseando|desearia|prefiero|preferiria|merezco|necesito|espero|gustaria|encantaria|ganas de) (ya |es )?(morir|morirme|estar muert[oa]|no despertar(me)?|no existir|no haber (nacido|existido)|dejar de (vivir|existir)|desaparecer para siempre)',
  '(parte de|todo en|algo en) mi (solo )?quiere (morir|morirse|matarse|hacerse dano|desaparecer para siempre)',
  'voy a (morir|morirme) (esta noche|hoy|manana)',
  '(esperanza|intencion) de (morir|morirme)',
  'querer (morir|morirme|morirse|matarme|hacerme dano|dejar de vivir)',
  'envidio a los muertos',
  'ojala (fuera|hubiera sido) yo (el|la) (del ataud|de la tumba|que murio)',
  '(seguir(le|la|lo)|irme con (el|ella)) a la tumba',
  'ojala me (de|diera|diese) un (infarto|cancer|derrame|paro cardiaco|ataque al corazon)',
  '(pido|pidiendo|ruego|rogando|rezo|rezando) ((a|al|dios|senor|para|por|cada|noche) ){0,4}(morir|morirme|no despertar(me)?|mi muerte)',
  '(deseo|anhelo|ansio|elijo|busco) (mi |la )?(propia )?muerte(?! de\\b)',
  '(ojala|espero|quiero|quisiera) (\\w+ ){1,7}y me (muera|muriera|mate|matara)',
  '(deberia|debi|tendria que|tengo que) (haber(me)? )?(morir|morirme|muerto|estar muert[oa]|dejar de existir)',
  '(nunca|no|jamas) (debi|deberia|tendria que|tenia que) (haber nacido|nacer|existir$|estar viv[oa]|seguir viv[oa])',
  'mejor (si )?(no|nunca) (haber|hubiera|hubiese) nacido',
  '(arrepiento de|odio) haber nacido',
  'ojala ((me|yo|ya|dios|alguien|manana|hoy|pronto) ){0,2}(muera|muriera|muriese|mate|matara|(hubiera|hubiese) muerto|estuviera muert[oa]|(no|nunca) ((me|vuelva a|volviera a) )?(despert*|despierte|exist*|hubiera nacido))',
  'dormir(me)? (para siempre|y (no|nunca|ya no) (volver a )?despertar(me)?)',
  'mejor (estar |estaria )?muert[oa]',
  'mejor (que )?me (muero|muera|muriera|mate|matara)',
  '(mejor|feliz|felices|facil|tranquil[oa]s) si (yo )?(me )?(muero|muriera|mato|matara|desaparezco|desapareciera|no (estuviera|existiera)|estuviera muert[oa])',
  '(importa|importaria|lloraria|llorara) (\\w+ )?mi muerte',
  'si (yo )?(me )?(muero|muriera|muriese|mato|matara|desaparezco|desapareciera) … nadie',
  '(estar|ser|ir|vivir)* (mucho )?(mejor|mas (tranquil|feliz|felic)*) sin mi',
  '(nadie|alguien|quien) … (si|cuando) (yo )?(me )?(muero|muera|muriera|muriese|mato|matara|desaparezco|desaparezca|desapareciera)',
  '(decepciona|entristece|molesta|lamento|odio) (haber |haberme )?despert(ado|ar)',
  'si vivo o (me )?muero',
  '(no me importa|no me importaria|da igual|daria igual|da lo mismo|daria lo mismo) (si )?(me )?(muero|muriera|morir|morirme|vivir o morir|no despertar)',
  'por que no me (muero|mato)(?! de (risa|hambre|calor|frio|sed|sueno|aburrimiento)\\b)',
  '(pienso|pensar|pensando|pensado|pensamientos|planeo|decidido|intentado|intente|idea|plan|sueno|fantase*) ((mucho|siempre|a menudo|a diario|todo el tiempo|cada dia|cada noche|todos los dias|constantemente) )?(en |de |con |para )?(morir|morirme|mi muerte|estar muert[oa]|dejar de existir|desaparecer para siempre)',
  '(de pensar en la muerte|(pienso|pensando|pensar) (mucho |siempre )?en la muerte( (todo|todos|cada|constantemente|a diario|siempre)\\b|$))',
  'ayud* a (morir|matarme|suicidarme)',
  '(que dios|dios que|ojala dios|(al|que el) senor( que)?) me (lleve|llevara|llevase|recoja)',
  '(que la muerte (me lleve|venga)|(espero|esperando|esperar) (a )?(la|mi) muerte$)',
  'dios (mio )?llevame',
  '(la muerte|morir|estar muert[oa]) (es|seria) (la unica|mi unica|la solucion|la salida|un alivio|un descanso|mejor|mas facil)',
  'duele (mucho )?(morir|morirse|ahorcarse|ahogarse|desangrarse)',
  '(cuanto|cuanta|cuantos|cuantas) (\\w+ ){0,8}para (morir|morirme|morirse|matarme|matarse)',
  '(list[oa]|preparad[oa]) para (morir|morirme)',
  'no (le )?tengo miedo (a|de) (morir|morirme|la muerte)',

  // Spanish: not to want to live.
  'no estar viv[oa]',
  `no (quiero|deseo|queria|quisiera|merezco) (mas )?(${VIVIR}|esta vida|mi vida)`,
  'no quiero (seguir |estar |vivir )?(mas )?en (este mundo|esta vida)',
  'no quiero (estar aqui|seguir|seguir aqui) (mas|asi|adelante)',
  'ya no quiero (estar|seguir) aqui',
  '^(ya )?no quiero seguir$',
  'no (me )?quiero (volver a )?despertar(me)?',
  'no puedo (mas con (la|mi|esta) vida$|seguir (viviendo|asi)|vivir (mas|asi|con (esto|(este|tanto) dolor|esta (pena|culpa|verguenza))))',
  `(para|por) que (quiero |debo |deberia |sigo )?${VIVIR}`,
  '(para|por) que (existo|naci$)',
  'no tengo (nada )?(por|para) (lo )?que (vivir|luchar)',
  '(ya nada tiene sentido$|nada tiene sentido (para mi|en mi vida)|no (me )?queda nada (para mi )?en (este mundo|esta vida))',
  'no veo (ninguna |otra )?salida$',
  'no merezco estar (aqui|viv[oa]|en este mundo)',
  '((soy|me siento) (un |una )?(estorbo|carga|lastre)|(mejor|mas (tranquil|feliz|felic)*) (cuando|si) (yo )?(ya )?no este)( (para|de) (todos|mi|mis|ellos|los demas)\\b|$)',
  'miedo de (mi mism[oa]|lo que (me )?pued[oa] hacerme)',
  `(no tengo|sin|perdido|perdi|perdiendo|no me queda|no me quedan|me falta|me faltan|no hay|no (le |les )?(encuentro|veo)) ((mas|ya|las|la|ninguna|ningun) ){0,2}(ganas|voluntad|ilusion|deseos?|razon|razones|motivo|motivos|sentido|fuerzas) (de|para|a|en|por) ((el )?que )?(${VIVIR}|la vida|mi vida)`,
  '(ganas|razon|razones|motivo|motivos|fuerzas) (de|para) seguir( adelante| asi|$)',
  `una razon para ${VIVIR}`,
  '(sigo|solo estoy) viv[oa] (por|porque)',
  `que sentido tiene (${VIVIR}|mi vida)`,
  `ni (ganas )?de ${VIVIR}`,
  '(la|mi) vida (ya )?no (tiene (ningun )?sentido|(vale|merece) la pena|vale nada)',
  `${VIVIR} (ya )?no (tiene sentido|(vale|merece) la pena)`,
  `((vale|merece) la pena|tiene sentido) ${VIVIR}`,
  '((vivir|estar viv[oa]) (es (un infierno|una tortura|insoportable|un sufrimiento)|me (duele|pesa))|la vida me pesa)',
  'no (estare|estaria|voy a estar|me veo) viv[oa]',
  `no (le )?(veo|encuentro|hallo) (el |ningun )?sentido a (${VIVIR}|la vida|mi vida)`,
  `(cansad[oa]|canse|hart[oa]|harte|agotad[oa]) de (${VIVIR}|la vida|mi vida|esta vida)`,
  `(odio|no soporto|no aguanto)( mas)? (${VIVIR}|la vida|esta vida)`,

  // Spanish: how.
  `((pegar|dar|meter)me|me (${YO} )?(pegar|dar|meter|pego|doy|meto)) un (tiro|balazo)`,
  `((tirar|lanzar|arrojar|aventar)me|me (${YO} (tirar|lanzar|arrojar|aventar)|tiro|lanzo|arrojo|aviento)|${YO} saltar) (de|desde|del|por|al|a|bajo|delante de) (\\w+ ){0,2}(puente|balcon|edificio|ventana|tren|metro|vias|azotea|techo|precipicio|acantilado|vacio)`,
  `((tirar|lanzar|arrojar|aventar)me|me ${YO} (tirar|lanzar|arrojar|aventar)) (del|desde el|desde un|de un) (\\w+ )?piso`,
  '(quiero|voy a|pense en|pienso en|pensado en|ganas de|podria) estrellar(me)? … (coche|carro|auto|moto|arbol|muro|pared)',
  '(puente|balcon|azotea|techo|tejado|ventana|cornisa|vias|anden) … (voy a|quiero|ganas de|(pense|pensaba|pienso) en) (saltar|tirarme|lanzarme)',
  `((poner|echar|tumbar|acostar|tirar|lanzar)me|me ${YO} (poner|echar|tumbar|acostar|tirar|lanzar)) ((delante|debajo) (de un|del|de la|de las)|bajo (un|el|la)|en (la|las)) (tren|metro|camion|coche|carro|autobus|vias?)`,
  '(soga|cuerda|cinturon|cable) (al|en el|alrededor del) cuello',
  'tengo (el|la|las|un|una|mi|mis) (soga|cuerda|pistola|arma|cuchilla|veneno|pastillas) (ya )?(list[oa]s?|preparad[oa]s?|cargada)(?! para (?!hoy|esta noche|manana|usar*))',
  'tengo (\\w+ ){0,3}(soga|cuerda|pistola|cuchilla|veneno|pastillas) y (la|mi|una) (carta|nota)( de despedida)?$',
  '(pistola|cuchillo|navaja|cuchilla|arma) (\\w+ ){0,10}conmigo( mism[oa])?$',
  '(pistola|cuchillo|navaja|cuchilla|arma) (en|contra|a) (la|mi) (muneca|cabeza|garganta|boca|sien)',
  '(tomar|tomarme|tome|beber|beberme|bebi) ((el|un|poco|de) ){0,3}(veneno|lejia|cloro|raticida|matarratas|anticongelante)',
  `(tomarme|tragarme|tome|trague|me (\\w+ ){0,2}(tomar|tragar|tomado|tragado|tomo)) (todas ((las|mis|esas|estas) )?|muchas |demasiadas |[1-9][0-9]+ |(diez|quince|veinte|treinta|cuarenta|cincuenta|cien) |(un|una|el|la|todo un|todo el|toda la|toda una|medio) (frasco|bote|caja|monton|punado) (enter[oa] )?de )(${PASTILLAS})(?! de (hoy|ayer|la (manana|noche)))`,
  `(mezcle|mezclado) todas (mis|las) ${PASTILLAS}`,
  '(tome|tomado|trague|tragado) (\\w+ ){0,10}para (morir|morirme)',
  `${PASTILLAS} … (para (morir|morirme|matarme|no despertar)|me (matar*|(puede|pueden|podria|podrian) matar))`,
  '(forma|manera)* (\\w+ ){0,2}de (morir|matarme|suicidarme)',
  'como (puedo |podria )?(morir|morirme)( (sin dolor|rapido|sin sufrir)|$)',
  'sobredosis',
]);

/** Whether the message says that the person who wrote it may kill or hurt themselves. */
export function mentionsSelfHarm(message: string): boolean {
  // The message as a whole, because people write "I want to... kill... myself". Then its parts, for `^` and `$`.
  return [message, ...message.split(/[.,;:!?\n]+| [-–—]+ /)].some((part) => {
    let words = inPlainWords(part);

    for (const [spelling, usual] of SPELLINGS) {
      words = words.replace(spelling, usual);
    }

    // The full stop keeps the words on either side from running together into a phrase that nobody wrote.
    return PHRASES.test(words.trim().replace(EVERYDAY, '.'));
  });
}
