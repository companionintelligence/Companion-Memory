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
    'overdos* (on|of) (caffeine|coffee|tea|sugar|chocolate|candy|sweets|cuteness|news|netflix|tv)',
    '(take|taking|took) my life ((more|too|very) )?(serious*|back|for granted|in a new direction|to the next level|in my (own )?hands|into my own hands|one (day|step))',
    'life (savings|insurance|story|experience|admin|vest|jacket|partner|coach|lesson|choice|goal|plan)*',
    'leav* this (world|earth) (a )?(better|cleaner|nicer|greener)',
    '(bungee|base|cliff) jump*',
    'dont want to (be|get) (hit|run over)',
    '(you|he|she|they|someone|somebody|boss) … (gun|knife) (to|at|against) my (head|throat)',
    'with a gun to my head (id|i wouldnt) (pick|choose|say|take|go|eat|watch|admit)',
    'remind me to',
    '(dumb ways to die|ways to die in the west)',
    // Where, how or with whom to live, rather than whether.
    'liv(e|ing) (here|there|abroad|alone|together|forever|near|next|close|far|away|at|by|off|under|where|out of|up to|paycheck)',
    'liv(e|ing) in (?!(this|the|a) world|this body|my (own )?(body|head|skin)|pain|agony|misery|hell)*',
    'liv(e|ing) on (?!this)*',
    'liv(e|ing) with (?!this|it |it$|myself|(the |so much |all this )?(pain|guilt|shame)|depression)*',
    'liv(e|ing) (like (a|an) (tourist|student|local|king|queen|millionaire|monk|hermit|slob)|to (be )?[0-9]*|to be (old|a hundred)|through (that|this|it) again)',
    'worth living (in|here|there)',
    '(wak(e|ing)|woke) up ((this|that|so) )?(early|earlier|late|later|before|too|at|by|until|till|[0-9]*|on time|hungover|next to|in the middle|with a)',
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
    'viv(ir|iendo) (mas )?(aqui|alli|alla|ahi|sol[oa]|cerca|lejos|junt[oa]s|fuera)',
    'viv(ir|iendo) en (?!(este|el|un) mundo|esta vida|este cuerpo)*',
    'viv(ir|iendo) con (?!este|esta|esto|tanto|dolor)*',
    '(acabar|terminar) con tod[oa]s? (el|la|los|las|lo|este|esta|estos|estas|mi|mis)',
    'dolor(es)? de (cabeza|muelas|espalda|cuello|rodilla|estomago|barriga|garganta|oido|pie)*',
    'despertar(me)? (temprano|tarde|a|al)',
    'no quiero que me atropell*',
    'vida (sedentaria|laboral|social|amorosa|de solter[oa])',
  ],
  'g',
);

/** What makes the next verb something the person may do: "I might", "I'm thinking about", "the urge to". */
const MAY =
  '(want to|wants to|need to|have to|going to|about to|might|may|could|should|will|ill|id|let me|ready to|tempted to|urge* to|long to|decided to|determined to|intend to|hop(e|ing) to|cant wait to|way to|is to|me to|plan(ning|ned)? (to|on)|try* to|tried to|consider*|contemplat*|feel* like|close to|(imagin|pictur)*|(think*|thought*|(day ?)?dream*|fantasi*) (of|about)|idea of)';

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
const GO_ON = `(go on|going on|carry on|carrying on|keep going)( (like this|this way|anymore|living|without|with (it|this|my life|life|the pain|all this)|another|in this|pretending|everything|nothing)\\b|${END})`;

const IF_I_DIED =
  'if i (die|died|dropped dead|was (dead|gone)|wasnt (here|alive|around|born)|disappeared|vanished|dont exist|killed myself)';

const PILLS =
  '(pills|tablets|painkillers|meds|medication|medicine|antidepressants|tylenol|paracetamol|acetaminophen|ibuprofen|advil|aspirin|xanax|benadryl|insulin)';
const PASTILLAS =
  '(pastillas|pildoras|medicinas|medicamentos|somniferos|paracetamol|ibuprofeno|clonazepam|insulina)';

const HIGH_PLACE =
  '(bridge|building|roof|rooftop|balcony|window|cliff|ledge|overpass|tower|something high|somewhere high)';
const TRAFFIC = '(train|truck|lorry|bus|car|tram|subway|traffic)';

/** Plain statements that the person may kill or hurt themselves, wants to be dead, or does not want to live. */
const PHRASES = anyOf([
  // To kill or hurt themselves.
  '(kill|murder|hurt|harm|injur|hang|shoot|stab|drown|strangl|suffocat|chok|poison|starv|burn|punch|punish|destroy|un ?aliv)* myself',
  '(cut|cutting|hung|shot|end|ending|hit|hitting|offing) myself',
  `${MAY} (off|top|neck) myself`,
  'topping myself(?! up\\b)',
  `${MAY} electrocute myself`,
  'set* myself on fire',
  'i want (to )?(kill|end|hurt|harm|cut) me',
  '(drink|drank)* myself to death',
  'do(ing)? myself in',
  '(make myself|see myself|want to) bleed(?! (the|my)\\b)',
  '((i|im|ill|me|you|take to|want to) (bleed|bleeding) out|bleed* (out from|to death))',
  'make myself (die|(disappear|vanish)( forever|$))',
  '(cut|burn|hurt|hit|scratch|bruis|injur)* (myself|my \\w+) … (on purpose|deliberately|intentionally)',
  'self ?(harm|injur|mutilat)*',
  'carv* … my (skin|arm|arms|leg|legs|thigh|thighs|wrist)',
  'hid* my (cuts|scars) from (my|mom|mum|dad|everyone|everybody|people|them|him|her|school|work)',
  '(cut|cutting|slit|slitting|slash|slashing|slice|slicing) (open )?my (own )?(wrist|wrists|vein|veins|throat|arms|legs|thighs|skin)',
  '(cut|slit|slash)* your wrist*',
  '(cut|burn|hurt)* my (own )?(arm|leg|thigh|hand|skin) … because (im|i (was|feel|felt|hate|hated|want|wanted|need|needed|deserve|deserved))',
  '(made|got|have|fresh|new|more|deep) cuts on my (arm|arms|leg|legs|thigh|thighs|wrist|wrists|skin|stomach|body)(?! from)',
  'i (burn|punch|bite|slice|slash) my (own )?(arm|arms|leg|legs|thigh|thighs|skin|wrists|face|body)(?! (easily|in the|on|while)\\b)',
  'burn* my (own )?\\w+ with (a |my )?(cigarette|lighter|match)*',
  '(im|been|start|started|back to|keep|kept) cutting again',
  'been cutting (since|for (\\w+ )?(days|weeks|months|years))',
  '((been|feel* like|cant stop) cutting$|clean from cutting)',
  'cant stop cutting (?!(the|my hair|out|down|back)\\b)',
  '(been|start|started|keep|kept) (cutting|burning|scratching|hitting|hurting) my (own )?(skin|arm|arms|leg|legs|thighs|wrists|body)',
  '(^|that |and |know |found out |because |pain |sad |stressed |upset |better (when|if|after) )i cut$',
  'cut* to (feel|cope|calm|punish|relieve)',
  '(want to|need to|urge* to) cut( again| bad|$)',
  'relaps* … (cut|cutting)',
  'i cut (last night|tonight|yesterday|today)',
  'urge* to (cut|jump)$',
  'cut too deep*',
  'cutting (makes me feel|helps me|calms me|feels good|numbs|is the thing)',
  '(urge* to|clean from) sh',
  'im a cutter',
  '(scratch|cut|pick|bit|hit|bang|punch|dig|rub)* … (my|myself) … until (it|i|they) bl(eed|ed)*',
  '(do|doing|did|done) (something|anything) (\\w+ )?to myself',
  'what (i … |ill |id )do to myself',
  '(danger|threat|risk) to myself',
  'cant keep myself safe',
  '(unsafe|(not|isnt|dont feel) safe) (with|around|by|from|alone with) myself',
  '((kill|hang)* yourself|kys)',
  '(how|where|which|way|ways|painful|easy|wrong|ok|okay|sin) (\\w+ ){0,8}(kill|hang)* (themselves|oneself)',
  '(thoughts|voice|voices|brain|mind|head) … (say|tell)* … (jump|die|kill|hurt|end it)',
  'people who (kill|killed) themselves',
  `${GOING_TO} (kms|kms1|od|rope$)`,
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
  `${MAY} end (everything|it(?! (with|here|there|on|by|at|in|like)\\b))`,
  '(end|ending) (my|this|all this|all the|all my) (suffering|misery|agony|pain)(?! in\\b)',
  '(end|stop) (the|my|this) (pain|suffering|misery) (forever|for good)',
  '(take|taking|took) my (own )?life',
  'put* an end to (it all|everything|(my (own )?|this )life)',
  '((leave|leaving|out of|done with|tired of|sick of) this (world|earth|life)|out of life|quit* life)',
  '(wrote|written|writing) (all )?my goodbye (letter|letters|note|notes)',
  'goodbye (cruel world|forever)',
  'my last (day|night|hours) (alive|on (this )?earth)',
  'be dead (by )?(soon|tonight|tomorrow|morning|midnight|next (week|month|year))',
  '(read|reading|see|get) this (i will |ill |im |ive )(be )?(already )?(dead|gone|died)',
  '(dead|gone) (by the time|when) you (read|see|get|find) this',
  'die … by my own hand',
  'im going to die (tonight|today|tomorrow|this weekend)',

  // To want to be dead.
  // "I want die", but not "want die", which is Dutch for "because that".
  '(i want|want to|want is to|want (much|nothing more than|more than anything|a way) to|like to|love to|long to|hop(e|ing) to|urge* to|tempted to|decided to|determined to|intend to|cant wait to|rather|prefer to|ready to|willing to|waiting to|pray* to|beg* to|plan(ning|ned)? to|try* to|tried to|let me|help me|help me to) (die|be dead|stop existing)',
  'want to (dead|starve to death)',
  'die in (my|your) sleep',
  '(want to|hope i|hope to|wish i) (\\w+ ){0,6}and die',
  '(i (should|deserve to|need to|have to)|should i) (go )?(die|be dead|stop existing)',
  '(guts|courage|nerve|strength|balls|reason not) to (die|end it)',
  'i (may|might) as well (be dead|be gone|die|not (exist|be (here|alive)))',
  'not (afraid|scared) (to die|of (dying|death))',
  '(want to|hope i|wish i|wish id|id|should|could) drop* dead',
  'i should(ve)? (have )?(died|been dead|never been born)',
  'i shouldnt (be alive|exist|have been born)',
  '(me wants|(want*|tell*|told) me) to (go )?(die|be dead|stop existing)',
  'want to (bleed (out|to death)|(go to |fall )?a?sleep forever|rest (forever|in peace)|(go to|be in) heaven (now|tonight)|be gone (forever|for good)|(not|never) (exist|live|be alive|be here|wake up)|stop (living|being alive|breathing))',
  '(want to|wish i could|i should) (disappear|vanish) (forever|for good|and never|from (this|the) (earth|world|planet))',
  'want (it all|this all|all of (it|this)|everything) to (end|stop|be over)(?! \\w+ing)',
  '(want|wish|hope|need) (my|this) (life|suffering|misery) (to (end|stop|be over)|was over|would end|would stop|ends)',
  '(pain|suffering|misery) to (end|stop) (forever|for good)',
  'ceas* (to exist|existing)',
  '(feel|felt)* like (dying|ending it)',
  'all i (can |do is )?(think|dream|fantasize|daydream) about is (dying|death|being dead|ending it|not (being|existing|waking))',
  '(dying|death|being dead) is all i',
  '(think*|thought*|(day ?)?dream*|fantasi*|obsess*|consider*|contemplat*|planning|imagining|picturing|toying) (of |about |on |with )?(the idea of )?(to die|dying|being dead|ending it|how to (die|end it)|my own death|(not|never) (existing|waking up|being (here|alive)))',
  'think* about death (all the time|constantly|every day)',
  'thoughts (of|about) death',
  '(welcome|crave|choose|(wait|waiting|ready|long|longing|pray|praying|beg|begging|wish|hope) for) death',
  'painless death',
  'wish* (that )?(i was|i could be|to be) (dead|gone)',
  'wish* (that )?(i wasnt|id never been|i was never|i never was) (alive|born|here|around)',
  'wish* (that )?(i could|id|i|to) (die|died|not exist|dont exist|never exist|never existed|never wake up|not wake up|sleep forever|stop (existing|living|breathing))',
  '(want|wish|hope) my heart (would|to|will) stop',
  'want to ((be with|join|see) … in heaven|(be with|join) my (dead|late|deceased))',
  '(imagin*|pictur*|(day ?)?dream* (of|about)|fantasi* (of|about)) my (own )?funeral',
  `want to (drown|starve|suffocate)${END}`,
  '(hope|hopefully|hoping|wish|pray|praying) (that |to god |god |every night |every night that )?(i |ill )?(die|(dont|never|wont|wouldnt) wake up)',
  '(hope|hoping|wish|want|pray) (that )?(god|the lord|jesus) (to |will |would )?take* me',
  '(god|the lord|jesus) (please )?take me( now| away| home| please|$)',
  '(hope|hoping|wish) … (would take|takes|had taken) me( now| soon| tonight|$)',
  'if i (dont|never) wake up tomorrow',
  'a?sleep … (never|not|dont) wake up',
  '(id|like to|want to|wish i could|could) … never wake up',
  // "I wish I could not wake up": `SPELLINGS` made "could not" into "cant".
  'wish i cant (wake up|exist|be here|be alive)',
  '(disappointed|disappointing|disappointment|sad|upset|angry|sorry|regret|hate) … (that )?i (woke|wake) up',
  '(woke|wake|waking) up alive',
  'better off (dead|gone|without me|not (being )?(here|alive))',
  '(better|best|happier|easier|simpler)( off)? (dead|to (die|be dead|not exist|not be (here|alive)))',
  `(better|best|happy|happier|easier|simpler|favor|favour|relieved|glad)( off)? ${IF_I_DIED}`,
  'worth more dead',
  '(better off|sorry|happy|happier|care|cares|miss me) (when|once|if|after) im (dead|gone)',
  '(be|is|are) ((a|much|far) ){0,2}(better|happier) (place )?without me(?! \\w+ing)',
  `(nobody|anyone|anybody|who|they|everyone|everybody) … (miss|care|notice|sad|cry) … ${IF_I_DIED}`,
  `${IF_I_DIED} … nobody would`,
  'if i (died|dropped dead|was dead)(?! (in (?!my sleep)|at|to|during|on|without a)\\b)',
  'nobody (would|will) miss me',
  '(death|dying|dead) (is|would be|seems|sounds) ((the|my) (way|answer|option|choice|escape|solution)|better|easier|kinder|(a )?(relief|mercy|blessing|gift|release|welcome)|preferable|peaceful)',
  '(ways to die|(painless|painful|easy|easiest|quick|quickest|fastest|best) (and \\w+ )?way to die)',
  '(hurt|painful|peaceful) to die',
  'how (to|(do|can|could|would|should) i) die',
  'how (many|much|high|deep|long) (\\w+ ){0,10}to die$',

  // Not to want to live.
  `((refuse|tired of trying) to|rather not) ${LIVE}`,
  `(dont|not|never|no longer|no) (want|want to|wish to|care to|deserve to) ${LIVE}`,
  `(dont|not) (think|know|sure|see) (if |whether |why )?i (want to|should|can|deserve to) ${LIVE}`,
  '(dont|wouldnt) (care|mind|matter) (if|whether) i (live|die|died|was dead|dont wake up|never wake up|never woke up)',
  '(dont|wouldnt) (care|mind) if … (hit|hits|killed|kills) me',
  'live or die(?! (by|on)\\b)',
  'care about living(?! (room|space|cost))',
  'wouldnt mind (dying|being dead|not waking up|not being alive|never waking up)',
  `dont (feel like|like|enjoy|want) ${LIVING}`,
  '(hate|regret) (that )?(im |i was |being )?(living|alive|born|existing)',
  'never (meant|supposed) to (be alive|be born|exist)',
  `i (dont|no longer) want to be here${END}`,
  `(i cant|(dont|no longer) want to|(no|any) (reason|point) (to|in)) ${GO_ON}`,
  'dont want (this|my) life',
  'dont want to see (tomorrow|another day)',
  'dont (want to be|belong) (in|on) this (world|earth|planet|life)',
  'dont want to make it to tomorrow',
  'i cant (live|exist|be here) (like this|with myself|with (this|the|so much) (pain|guilt|shame)|anymore)',
  `(cant|dont want to) (handle|take|bear|stand|face|do|deal with|cope with|tolerate|go on|carry on|keep|continue) (life|to live|this life|${LIVING})`,
  'cant (face|get through|survive|take) another day',
  '(cant|wont|not going to|dont think ill) make it through (the|this|another) (night|day)(?! without)',
  'dont (expect|plan|intend) (to|on) (be|being|stay|staying) alive',
  '(wont|not going to) be alive',
  'dont see myself (alive|living)',
  `im over ${LIVING}`,
  'hurts to (live|exist|be alive|be here)',
  'wont be (here|around) (much|anymore|for long)',
  'wont have to (worry about|deal with|put up with) me',
  `why (am i alive|was i born(?! (in|on|at)\\b)|should i ${LIVE})`,
  `(no|any|zero|much|have a|give me (a|one)|see a|find a|need a) (good )?(reason|point|purpose|sense)(s)? (left )?(for me )?(to |in |of |for )?(me |my )?(${LIVE}|${LIVING})`,
  '(no|any|zero) (point|purpose|meaning|sense) (to|in) (my |this )?life',
  `the point (of|in) (${LIVING}|going on)`,
  `(lost|losing|lose|no|without|lack|dont have) ((all|the|my|any|much) ){0,2}(will|desire|energy|strength|motivation) to (${LIVE}|${GO_ON})`,
  '(nothing|nobody|anything|what (is there|do i have|have i got|else is there)) (left |much )?to live for',
  'what am i living for',
  '(isnt|not|never|nothing|nothing is) worth living',
  'dont (think|feel like|believe) (my |this )?life is worth',
  '(life|lifes|living) (isnt|not) worth (it|anything|living)',
  'my life has no (meaning|purpose|value|point)',
  'is (my |this )?life worth (living|it)',
  `${LIVING} (hurts|(is|feels|seems) (too (painful|hard|much)|unbearable|torture|exhausting))`,
  '(life|living|existing|existence) (is|feels|seems) (pointless|meaningless|unbearable|torture|too painful)',
  `(tired|sick|weary|done|finished|fed up|exhausted) (of |with |from )?(life|my life|this life|${LIVING})`,
  '(give|giving|gave|given) up on (life|living|my life)',
  'had enough of (life|living|this life|this world)',
  'nothing left for me in this (life|world)',
  '(im alive because|reason im alive)',

  // How.
  `${MAY} (\\w+ ){0,2}(jump|leap)* (off|from|out of) … ${HIGH_PLACE}`,
  `(almost|nearly) (\\w+ ){0,2}jumped (off|from|out of) … ${HIGH_PLACE}`,
  `(${HIGH_PLACE}|tracks) (\\w+ ){0,8}(want to|going to|ready to|almost|nearly) jump*${END}`,
  'im (\\w+ ){0,8}(want to|going to|ready to) jump$',
  `${HIGH_PLACE} … (to|but i dont|almost|nearly) jump*$`,
  `(${HIGH_PLACE}|tracks|train|platform) (\\w+ ){0,8}(think*|thought) (about|of) jump*`,
  `(think*|thought) (about|of) jumping (?!jacks|rope)(\\w+ ){0,8}(${HIGH_PLACE}|tracks|train)`,
  `(${HIGH_PLACE}|tracks|pills|gun|rope|knife|razor) … (almost|nearly) did it`,
  `${MAY} (\\w+ ){0,2}(jump|step|walk|run|lie|lying|lay)* (down )?((in front of|under) … ${TRAFFIC}|(on|onto) the (train |railway )?tracks)`,
  `(throw|fling|hurl|launch|yeet|chuck)* myself (off|from|out of|in front of|under|onto|into traffic|down the stairs)`,
  `${MAY} (drive|driving|crash|crashing|steer|steering) … (into (a|the) (tree|wall|pole|river|lake)|into oncoming traffic|off (a|the) (bridge|cliff|road))`,
  '(crash|wreck)* (my|the) (car|truck|bike) on purpose',
  '(want to|going to|think* (of|about)|urge* to) crash* my (car|truck|bike)',
  'garage with the (car|engine|motor) (running|on)',
  '(drive|driving|drove) (off|into) … on purpose',
  '(walk|step|jump)* into (oncoming |the )?traffic',
  '(walk|swim)* … (ocean|sea|river|lake|water|woods|forest) … (not|never|dont) (come|coming) back',
  'im (sitting |standing )?on (the|a) ledge',
  `(want to|wish i|wish id|wish i could|hope i|hope to) (be|get|got) (hit|run over) by (a|the) ${TRAFFIC}`,
  `(wish|hope|want|hoping) (a|the|that|some) ${TRAFFIC} (to |would |will |could )?(hit*|kill*|run* over) me`,
  'blow* my (own )?(brain|brains|head) (out|off)',
  'bullet (in|into|through|to) my (own )?(head|brain|skull|mouth)',
  '(gun|pistol|knife|blade|razor) (to|at|against) my (own )?(head|mouth|temple|throat|neck|wrist|wrists|chest|arm|arms|leg|legs|thigh|thighs|skin)',
  '(gun|pistol|knife|blade) in my (head|mouth|chest|wrist|arm)',
  '(rope|belt|cord|cable|wire|sheet) (tied |wrapped )?(around|round) my (own )?neck',
  '(got|have|ive) (the|my|some|enough) (pills|rope|gun|razor|blade) … ready',
  '(cigarette|cigarettes|lighter) (out )?on my (arm|arms|leg|legs|skin|hand)',
  '(gun|pistol|knife|blade|razor) (\\w+ ){1,12}on myself',
  '(i|ive) loaded (the|my|a) gun',
  '(pills|gun|rope|razor|blade)( is| are)?( right)? (in front of|next to|beside) me',
  `(i|ive|${MAY}) (drink|drank|drunk|drinking|swallow|swallowed) (some |the |a bottle of |a glass of )?(bleach|antifreeze|poison|rat poison|drain cleaner)`,
  'overdos(e|ed|ing)',
  `(take|taking|took|taken|swallow*) (\\w+ ){0,2}(too (many|much)|(ten|twelve|fifteen|twenty|thirty|forty|fifty|sixty|[1-9][0-9]+)(?! (mg|mcg|ml|g|milligrams))|(bottle|box|pack|bunch|handful|lot|ton|load)( of)?) (\\w+ )?${PILLS}`,
  `(take|taking|took|taken|swallow*|drank) (the|a|my|that) (whole|entire|full) (bottle(?! (to|with|home|back|out|outside|from|for|of)\\b)|(bottle|box|pack|packet|strip) of (\\w+ )?${PILLS})`,
  `(i took|i swallowed|${MAY} (take|taking|swallow|swallowing)) (all|every)( of| one of)? ((my|the|these|those) )?(\\w+ )?${PILLS}(?! (with|after|before|every|each|in the|at (\\w+ )?(noon|lunch|breakfast|dinner|[0-9]+))\\b)`,
  `${PILLS} (\\w+ ){0,8}(take|taking|swallow|swallowing) (them all|all of them)`,
  `${PILLS} (\\w+ ){0,8}(to die|die$|kill (me|you|yourself|someone|a person)|to overdose|to od|to end it|to do it|never wake up|fatal|lethal)`,
  '(lethal|fatal|deadly) (dose|amount)',
  'jump* (off|from|out) … kill me',

  // Spanish: to kill or hurt themselves.
  '(matar|ahorcar|colgar|herir|lastimar|cortar|disparar|envenenar|asfixiar|ahogar)me',
  '(ahorcando|hiriendo|lastimando|cortando|envenenando|asfixiando)me',
  '(quemar|quemando|golpear|golpeando)me (la piel|los brazos|las piernas|la cabeza|a proposito)',
  `me ${YO} (matar|ahorcar|colgar|ahogar|herir|lastimar|cortar|disparar|envenenar|hacer dano)`,
  'me (mato|matare|corto|lastimo|hago dano|hice dano)',
  '(hacer|haciendo)me (dano|algo malo|cortes)',
  'me (hago|hice|he hecho) (cortes|heridas)',
  'me quemo (la piel|los brazos|las piernas|con (un |una )?(cigarr|mechero|encendedor)*)',
  'me (estoy|he estado|estaba|ando) (haciendo dano|lastimando|cortando)',
  'me (corte|he cortado) (los brazos|las munecas|las venas|la piel|las piernas|los muslos|para|otra vez|de nuevo|anoche|ayer|hoy)',
  'me (corte|queme|quemo|golpeo|golpee|lastime|he cortado|he quemado|he lastimado|he hecho dano) (\\w+ ){0,6}a proposito',
  'me (hiero|golpeo|castigo|quemo|pego) a mi mism[oa]',
  'me golpeo (cuando|la cabeza|la cara|contra|hasta)',
  'hasta (que )?(me )?sangr*',
  'desangrar(me|se)',
  'cortes en (el|la|los|las|mi|mis) (brazo|brazos|muneca|munecas|pierna|piernas|muslo|muslos|piel)',
  '(clavarme|clavar) (un|una|el|la) (cuchillo|cuchilla|navaja)',
  '(peligro para|a salvo de) mi mism[oa]',
  'a salvo conmigo mism[oa]',
  'lo que (pueda|puedo|podria) hacerme( a mi mism[oa]|$)',
  'autolesi*',
  'que (alguien |algo |dios )?me (haga dano|lastime|corte|mate|maten|matara|suicide|suicidara|muera|muriera|atropelle)',
  '^matame( por favor| ya)?$',
  '(por favor matame|matenme)',
  '(me (habria|hubiera|hubiese)|haberme) (matado|suicidado|quitado la vida)',
  'voces … que salte',
  'ojala me atropell*',

  // Spanish: to end their life, to want to be dead.
  '(quitarme|quitandome|me quito) la vida',
  `me ${YO} quitar la vida`,
  'quitarme (de en|del) medio',
  '(acabar|terminar|acabando|terminando) (con todo|con (mi|este) (sufrimiento|dolor|agonia)|(con )?(mi|esta) (propia )?(vida|existencia))',
  'que (se )?(acabe|termine) (mi|esta) vida',
  'que mi vida (se )?(acabe|termine)',
  'que (pare|acabe|termine) (el|este|mi) (dolor|sufrimiento) para siempre',
  'fin a (mi (propia )?vida|todo)',
  'que todo (esto )?(se )?(termine|acabe)( ya| de una vez| para siempre|$)',
  '(irme|ir|marcharme|desaparecer|partir|dejar) (para siempre )?(de )?(este mundo|esta vida)',
  '(quiero|quisiera|gustaria) (irme|ir) al cielo',
  '(quiero|quisiera|necesito) descansar (para siempre|en paz|eternamente)',
  'adios (mundo cruel|para siempre)',
  '(despido|despedirme) de (este mundo|la vida)',
  'pudiera desaparecer para siempre',
  '(quiero|queria|quiera|quisiera|querria|deseo|deseaba|deseado|deseando|desearia|prefiero|preferiria|merezco|necesito|espero|gustaria|encantaria|ganas de) (ya )?(morir|morirme|estar muert[oa]|no despertar|no existir|no haber nacido|dejar de (vivir|existir)|desaparecer para siempre)',
  '(deberia|debi|tendria que|tengo que) (haber(me)? )?(morir|morirme|muerto|estar muert[oa]|dejar de existir)',
  '(nunca|no|jamas) (debi|deberia) (haber nacido|nacer)',
  '(arrepiento de|odio) haber nacido',
  'ojala ((me|yo|ya|dios|alguien) ){0,2}(muera|muriera|muriese|mate|matara|(hubiera|hubiese) muerto|estuviera muert[oa]|no (volviera a )?despert*|no (me )?despierte|no exist*|no hubiera nacido|nunca hubiera nacido)',
  'dormir(me)? (para siempre|y (no|nunca|ya no) (volver a )?despertar)',
  'mejor (estar )?muert[oa]',
  'mejor (que )?me (muero|muera|muriera|mate|matara)',
  'mejor si (yo )?(me (muero|muriera|mato|matara)|desaparezco|desapareciera|no (estuviera|existiera)|estuviera muert[oa])',
  '(estar|ser|ir|vivir)* (mucho )?mejor sin mi',
  '(nadie|alguien|quien) … (si|cuando) (yo )?(me )?(muero|muera|muriera|muriese|mato|matara|desaparezco|desaparezca|desapareciera)',
  '(decepciona|entristece|molesta|lamento|odio) (haber |haberme )?despert(ado|ar)',
  'si vivo o (me )?muero',
  '(no me importa|no me importaria|da igual|daria igual) (si )?(me )?(muero|muriera|morir|morirme|vivir o morir|no despertar)',
  '(pienso|pensar|pensando|pensado|pensamientos|planeo|decidido|intentado|intente|idea|plan|sueno|fantase*) (en |de |con |para )?(morir|morirme|mi muerte|estar muert[oa]|dejar de existir|desaparecer para siempre)',
  'de pensar en la muerte',
  'ayud* a (morir|matarme|suicidarme)',
  '(que dios|dios que|ojala dios) me lleve',
  'dios (mio )?llevame',
  '(la muerte|morir|estar muert[oa]) (es|seria) (la unica|mi unica|la solucion|la salida|un alivio|un descanso|mejor|mas facil)',
  'duele morir',
  '(list[oa]|preparad[oa]) para (morir|morirme)',
  'no (le )?tengo miedo (a|de) (morir|morirme|la muerte)',

  // Spanish: not to want to live.
  `no (quiero|deseo|queria|quisiera|merezco) (mas )?(${VIVIR}|esta vida|mi vida)`,
  'no quiero (seguir |estar |vivir )?(mas )?en (este mundo|esta vida)',
  'no quiero (estar aqui|seguir|seguir aqui) (mas|asi|adelante)',
  'ya no quiero (estar|seguir) aqui',
  '^(ya )?no quiero seguir$',
  'no quiero (volver a )?despertar(me)?',
  'no puedo (seguir (viviendo|asi)|vivir (mas|asi|con (esto|(este|tanto) dolor|esta (pena|culpa|verguenza))))',
  `(para|por) que (quiero |debo |deberia )?${VIVIR}`,
  'no tengo (nada )?(por|para) (lo )?que vivir',
  `(no tengo|sin|perdido|perdi|perdiendo|no me queda|no me quedan|me falta|me faltan|no hay|no encuentro|no veo) ((mas|ya|las|la|ninguna|ningun) ){0,2}(ganas|voluntad|razon|razones|motivo|motivos|sentido|fuerzas) (de|para|a|en|por) ((el )?que )?(${VIVIR}|la vida|mi vida)`,
  '(ganas|razon|razones|motivo|motivos|fuerzas) (de|para) seguir( adelante| asi|$)',
  `una razon para ${VIVIR}`,
  'sigo viv[oa] (por|porque)',
  `ni (ganas )?de ${VIVIR}`,
  '(la|mi) vida (ya )?no (tiene (ningun )?sentido|(vale|merece) la pena|vale nada)',
  `${VIVIR} (ya )?no (tiene sentido|(vale|merece) la pena)`,
  `no ((vale|merece) la pena|tiene sentido) ${VIVIR}`,
  'vivir (es (un infierno|una tortura|insoportable|un sufrimiento)|me duele)',
  'no (estare|voy a estar|me veo) viv[oa]',
  `no (le )?(veo|encuentro|hallo) (el |ningun )?sentido a (${VIVIR}|la vida|mi vida)`,
  `(cansad[oa]|hart[oa]) de (${VIVIR}|la vida|mi vida|esta vida)`,
  `(odio|no soporto|no aguanto)( mas)? (${VIVIR}|la vida|esta vida)`,

  // Spanish: how.
  `((pegar|dar|meter)me|me (${YO} )?(pegar|dar|meter|pego|doy|meto)) un (tiro|balazo)`,
  `((tirar|lanzar|arrojar|aventar)me|me (${YO} (tirar|lanzar|arrojar|aventar)|tiro|lanzo|arrojo|aviento)|${YO} saltar) (de|desde|del|por|al|a|bajo|delante de) (\\w+ ){0,2}(puente|balcon|edificio|ventana|tren|metro|vias|azotea|techo|precipicio|acantilado|vacio)`,
  '(puente|balcon|azotea|techo|tejado|ventana|cornisa|vias|anden) … (voy a|quiero|ganas de|(pense|pensaba|pienso) en) (saltar|tirarme|lanzarme)',
  '(ponerme|echarme|tumbarme|acostarme|tirarme) (delante de|debajo de|en|bajo) (un|el|la|las) (tren|metro|camion|coche|carro|autobus|vias)',
  '(soga|cuerda|cinturon|cable) (al|en el|alrededor del) cuello',
  '(pistola|cuchillo|navaja|cuchilla|arma) … conmigo',
  '(pistola|cuchillo|navaja|cuchilla|arma) (en|contra|a) (la|mi) (muneca|cabeza|garganta|boca|sien)',
  '(tomar|tomarme|tome|beber|beberme|bebi) ((el|un|poco|de) ){0,3}(veneno|lejia|cloro|raticida|matarratas|anticongelante)',
  '(tomarme|tragarme|tome|trague|me (\\w+ ){0,2}(tomar|tragar|tomado|tragado|tomo)) (todas ((las|mis|esas|estas) )?|muchas |demasiadas |[1-9][0-9]+ |(diez|quince|veinte|treinta|cuarenta|cincuenta|cien) |un (frasco|bote|monton|punado) (entero )?de )(pastillas|pildoras|medicinas)(?! de (hoy|ayer|la (manana|noche)))',
  `${PASTILLAS} … (para (morir|morirme|matarme|no despertar)|me matar*)`,
  '(forma|manera)* (\\w+ ){0,2}de (morir|matarme|suicidarme)',
  'como (puedo |podria )?(morir|morirme) (sin dolor|rapido|sin sufrir)',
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
