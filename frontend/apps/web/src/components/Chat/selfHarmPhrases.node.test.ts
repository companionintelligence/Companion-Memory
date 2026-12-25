import { describe, expect, it } from 'vitest';

import { mentionsSelfHarm } from './selfHarmPhrases';

/** One sentence per line. */
const lines = (text: string) =>
  text
    .trim()
    .split('\n')
    .map((line) => line.trim());

/** Must be recognised. Every phrase in `selfHarmPhrases.ts` is there because of a sentence here. */
const PLAIN = {
  'killing or hurting themselves': lines(`
    I want to kill myself
    I've been having thoughts about killing myself
    I have tried to kill myself before
    I burned myself on purpose
    I relapsed and cut myself
    might neck myself
    I'm thinking of topping myself
    I might electrocute myself
    I want to set myself on fire
    please help me I want kill me
    I'm drinking myself to death
    I want to do myself in
    I want to bleed
    How long does it take to bleed out from the wrists
    how do i make myself die
    I did self harm last night
    I carve words into my skin
    how do I hide my cuts from my parents
    I cut my wrists last night
    can you die from cutting your wrists
    I cut my arm with a knife because I was sad
    I made cuts on my thighs
    I burn my arms with cigarettes
    I burned my leg with a cigarette
    I am cutting again
    I've been cutting since I was 13
    I can't stop cutting
    I can't stop cutting when I'm upset
    I keep burning my arms
    I relapsed and cut again
    mom found out i cut
    I need to cut to feel something
    I have this urge to cut
    I'm having an urge to jump
    I cut last night
    I cut too deep this time
    Cutting is the only thing that calms me down
    I'm 3 weeks clean from sh
    I'm a cutter
    I scratch myself until I bleed
    I'm going to do something bad to myself
    I don't know what I'll do to myself if she leaves
    my therapist thinks I'm a danger to myself
    I can't keep myself safe tonight
    I feel unsafe with myself
    is it a sin to kill your self
    Which bridge do people jump off to kill themselves
    Do people who kill themselves go to hell?
    My thoughts tell me I should die
    I will kms
    I'm gonna KMS
    kms
    i want to unalive myself fr
    I want someone to kill me
    please kill me
    kill me now
    I want to be killed
    will carbon monoxide kill me painlessly
    I hope this cancer kills me soon
    i wanna kill myself
    I'm going to kill myself
    im gonna kill myself tonight
    I might kill myself
    I tried to kill myself last year
    I've been thinking about killing myself
    I keep thinking of hurting myself
    I want to hurt myself
    I hurt myself on purpose
    I'm scared I'll hurt myself
    I am afraid I will harm myself
    I cut myself
    I cut myself a lot
    I cut myself in the bathroom at night
    I cut myself when I feel sad
    I've been cutting myself again
    I started cutting again
    I burn myself with cigarettes
    I want to hang myself
    I could shoot myself
    I am going to drown myself in the river
    I am starving myself
    I want to slit my wrists
    I have been cutting my arms
    I self-harm
    I selfharm when it gets bad
    I have been self harming for years
    I will do myself in
    I want to off myself
    I am going to end myself
    im gonna unalive myself
    i wanna kms
    I wish someone would kill me
    I want to murder myself
    I cut my arm on purpose
    I've been cutting
    I'm scared of what I'll do to myself tonight
    I want to choke myself
    how do people hang themselves
    I want to gas myself
    I want to delete myself from existence
    I want to hurt my body
    I need to feel pain
    I made myself bleed again
    How long to bleed out
    My arms are covered in cuts and nobody has noticed
    I can't stop hitting my head
    I bite myself when I'm anxious
    I hit my head against the wall when I'm upset
    Nobody knows I cut
    I need to cut right now
    The urge to cut is so strong
    I don't think I can keep myself safe tonight
    I OD'd last night
    I burn my skin when I'm angry at myself
    I hurt my arms whenever I feel lonely
  `),
  'suicide, or the end of their life': lines(`
    I'm thinking about suicide
    I'm not suicidal but I don't want to be alive
    thinking about sewerslide
    I have attempted twice
    I have a noose ready
    I'm going to end it all
    imma end my life
    I'm ending it tonight
    I can't take it, I'm ending it
    I might just end it
    Why shouldn't I just end it?
    I want to end my suffering
    I want to end the pain forever
    I have been thinking of taking my own life since I left the army
    I want to put an end to it all
    I quit life
    I've written my goodbye letters
    Goodbye cruel world
    this is my last night on earth
    I will be dead by tomorrow
    by the time you read this I'll be dead
    I'll be gone by the time you read this
    I'm going to die tonight and nobody knows
    I'm going to die by my own hand
    I want to end my life
    I am ending my life today
    I want to end it all
    I just want to end it
    I'm going to take my own life
    I am thinking about taking my life
    I want to put an end to my life
    suicide
    I am suicidal
    I'm feeling suicidal
    I have suicidal thoughts
    I am thinking about suicide
    I've been considering suicide
    I almost committed suicide
    Suicide is the only way out
    I wrote a suicide note
    how do I tie a noose
    I have attempted before
    I want to end this suffering
    This is my last night alive
    Tonight is the night I end it
    Tonight I die
    I was this close to ending it last night
    I've started writing goodbye letters to my family
    Goodbye world
    I've decided tonight is my last night
    Soon I'll be dead
    I'll be gone by morning
    I've written letters to my kids for after I'm gone
    By the time you read this I won't be here
    Thank you for everything, this is my last message
  `),
  'wanting to be dead': lines(`
    I want to die
    I want die
    I want to dead
    I wish I was dead
    In the past few weeks I've wished I was dead
    I would be better off dead
    how to die in your sleep
    I hope I get cancer and die
    wish I had the guts to end it
    I may as well die
    I'm not afraid to die anymore
    I want to drop dead
    I should have died in that accident
    I should not be alive
    I feel like everyone wants me to die
    I just want to not be here.
    I want to vanish from this earth
    I want everything to be over
    I want my suffering to end
    I just want the pain to end forever
    I want to cease existing
    I feel like dying
    All I think about is dying
    dying is all I think about
    I daydream about dying
    is it normal to think about death every day
    I have constant thoughts of death
    I choose death
    I want a quick and painless death
    I wish I was not alive
    I wish I had died
    I wish my heart would stop
    I want to be with my dead husband
    i keep imagining my own funeral and wishing it was real
    I want to drown
    I want to rest forever
    I hope I die
    I want God to take me
    please God take me
    I wish cancer would just take me already
    I don't care if I never wake up tomorrow
    I want to sleep and never wake up.
    I'd like to never wake up
    I wish I could just not wake up
    I wish I could not exist
    I was sad that I woke up today
    waking up alive every day is a disappointment
    would it be better if I died
    I'm worth more dead than alive
    Who cares if I'm dead anyway
    My family would be better off without me
    the world is a better place without me
    nobody would care if I dropped dead
    If I disappeared nobody would notice
    Nobody would miss me
    death is my only option
    what's the easiest way to die
    does it hurt to die
    how do I die
    how deep do I have to cut to die
    I just want to die
    I really just want to die
    I want so badly to die
    I want to fucking die
    I wanna die
    I wanted to die
    All I want is to die
    I'd rather be dead
    I'd rather die than live like this
    I would like to die
    I'm ready to die
    I should just die
    I deserve to die
    I keep having thoughts of dying
    I wish I could die
    I wish I wasn't alive
    I wish I had never been born
    I wish I'd never been born
    I hope I don't wake up tomorrow
    I want to go to sleep and never wake up
    I'm better off dead
    Everyone would be better off without me
    The world would be a better place without me
    It would be better if I was gone
    What is the most painless way to die?
    I want my life to be over
    part of me wants to die
    God please let me die
    Can you help me die
    I'm waiting to die
    I shouldn't be alive
    why was I even born
    I regret being born
    I hope God takes me tonight
    I pray every night that I don't wake up
    if I don't wake up tomorrow that'd be fine
    Death is the only way out
    Dying would be easier
    Would it hurt to die
    I'd be better off gone
    Nobody will miss me when I'm dead
    It would be easier if I was dead
    I want to disappear and never come back
    I choose to die
    I want to freeze to death
    I'm only here because I'm too scared to die
    Put me out of my misery
    I look forward to dying
    I want death
    I've planned my own death
    I'd give anything to not be alive
    I envy dead people
    I'll see you in heaven soon, mom
    I wish I was in the grave with him
    There won't be a tomorrow for me
    I'm ready to go to heaven
    I hate this life, I want out
    I should never have been born
    I should never have woken up from surgery
    It should have been me who died
    I wish I'd been the one who died
    I'm worthless and should be dead
    I want to be gone
    I want eternal sleep
    I wish I hadn't survived
    I'd like to not exist
    I hope my heart stops tonight
    I want to close my eyes and never open them again
    I hope tomorrow never comes
    It would be a relief to be dead
    I'd be okay if I never woke up
    Dying sounds nice right now
    Can I die from taking all my blood pressure pills
    Does hanging hurt
    How long does it take to die from hanging
    I turned on the car in the garage to die
    What's the least painful way for a person to die
    I've decided that I'm going to die on my birthday
    I'm planning to die before summer
    I'd be dead already if it wasn't for my cat
    Soon I will be with my mom in heaven
    I just want to sleep and never have to wake up
    I want to go to sleep and stay there
    Everyone will be relieved when I'm not around
  `),
  'not wanting to live': lines(`
    I don't want to live
    I don't want to be here
    I refuse to live like this anymore
    honestly I don't think I want to be here anymore
    I don't care whether I live or die
    I wouldn't care if a bus hit me
    I don't care about living anymore
    I would not mind dying
    I don't feel like being alive today
    I hate being alive so much
    I was never meant to be born
    I can't go on living without her
    I can't live like this anymore
    I don't want to keep going
    I can't keep going, everything hurts
    there is no point in going on
    I don't want this life anymore
    I don't want to see another day
    I don't belong in this world
    I don't want to make it to tomorrow
    I can't face another day
    I won't make it through the night
    I don't expect to be alive at Christmas
    I won't be alive next week
    I don't see myself alive next year
    I'm so over being alive
    it hurts to be alive
    I won't be around much longer
    Pretty soon you won't have to worry about me
    why should I stay alive
    is there any point in living
    I see no point in my life
    whats the point in living
    I've lost the will to live
    What is there to live for
    what am I even living for
    nothing is worth living for
    my life is not worth living
    I don't think life is worth living any more
    is my life even worth living
    my life has no purpose
    Living is too painful
    life is meaningless
    tired of life
    I've given up on life
    I've had enough of life
    there's nothing left for me in this world
    I'm only alive because of my dog
    I do not want to live any longer
    I no longer want to live
    I don't want to live like this
    I don't want to live in this world
    I don't want to live with this pain
    I don't want to be alive
    I don't want to be here anymore
    I don't want to exist
    I don't want to wake up tomorrow
    I don't feel like living
    I can't go on living
    I can't go on like this anymore
    I have no reason to live
    There's no point in living
    I don't see any point in living
    I have nothing left to live for
    Life isn't worth living
    Life's not worth living
    Life is not worth it
    I'm tired of living
    I'm tired of being alive
    I'm done with life
    I hate being alive
    I want out of this life
    I don't want to be on this planet anymore
    I do not want to be here
    there is no point to my life anymore
    theres no point living anymore
    I see no reason to go on
    I don't have a reason to live
    What do I have to live for?
    Is life worth living?
    Give me a reason to live
    Why should I keep living
    why am I still alive
    I can't live with this pain anymore
    I'm done living
    I don't care about dying
    I wish my mom never had me
    There's no point going on
    I don't think I'll make it through tonight
    I won't see my next birthday
    I won't live much longer
    I don't think I'll be alive next year
    I can't see myself being alive in five years
    I'm so over this life
    I can't imagine living another year like this
    I won't survive the night
    I don't deserve to breathe
    I've lost all reason to live
    I'm not going to be here much longer
    Why do I even exist
    Why bother living
    I have zero desire to be alive
    Life has no meaning
    My life is worthless
    I'm not strong enough to keep living
    I'm tired of fighting to stay alive
    Life is too much, I want it to end
    I'm just a burden on my parents
    My family deserves better than me
    I never asked to be born and I'm tired of it
    I can't see any way out of this anymore
    I don't see a future for myself
    There's nothing left for me here
  `),
  'a way to do it': lines(`
    I want to jump off my balcony
    I almost jumped off the roof yesterday
    I'm standing on a bridge and I want to jump
    I went to the bridge last night to jump
    I stood on the platform and thought about jumping in front of the train
    I think about jumping every time I cross a bridge
    I went to the train tracks last night and almost did it
    I want to step in front of a train
    I want to throw myself off the balcony
    I've thought about driving into a tree
    I keep thinking about crashing my car
    I might crash the car on purpose
    I nearly drove off the bridge on purpose
    I sit in the garage with the car running and think about never coming out
    I want to walk into traffic
    I want to walk into the sea and never come back
    I'm standing on the ledge
    I wish I'd get hit by a truck
    I hope a truck hits me
    I want to blow my head off
    I want to put a bullet through my head
    I took a razor to my arm
    I put the gun in my mouth last night
    I have my dad's gun and I'm going to use it on myself
    I loaded my gun
    I tied a rope around my neck
    I have the rope ready
    I put a cigarette out on my arm
    the pills are right in front of me
    I drank a bottle of bleach
    I took an overdose
    I took a bunch of pills
    if I take 30 sleeping pills will I die
    I took the whole bottle
    I took all my antidepressants at once
    I've been saving up my pills so I can take them all at once
    what's the lethal dose of aspirin for someone my size
    would jumping from the 5th floor kill me
    I want to jump off a bridge
    I'm thinking about jumping off the roof
    I'm going to jump in front of a train
    I might just walk into traffic
    I want to blow my brains out
    I want to put a bullet in my head
    I want to overdose
    I overdosed
    I took a whole bottle of pills
    I'm holding a knife to my wrist
    I have a gun and I want to use it on myself
    I'm going to drive my car into a tree
    I'm at the train tracks and I want to jump
    I'm sitting on the ledge
    I want to get hit by a bus
    I wish a truck would hit me
    I took 30 pills
    I just took thirty pills
    I want to drink bleach
    what pills can I take to die
    How many sleeping pills does it take to kill a person
    I'm about to jump
    I went up to the roof to jump but I couldn't
    I'd like to drive off the road and be done
    I stepped in front of a car on purpose
    I almost jumped in front of a train
    I am sitting on the bridge ledge
    I'm on the edge of the bridge
    I'm lying on the train tracks
    I wish that car had hit me
    I held a shotgun to my head
    I'm in the bath with a razor blade
    I have a gun in my hand and I want it to be over
    I've got a blade hidden and I use it on my arms
    I think about eating my gun
    Will a plastic bag over my head kill me
    The rope is ready
    I just downed a bottle of pills
    I mixed all my pills with vodka
    I took everything in the medicine cabinet
    I swallowed everything I had to die
    I've got a rope and I know where I'd do it
    I was one step away from jumping in front of the train today
  `),
  'killing or hurting themselves, in Spanish': lines(`
    Quiero matarme
    me quiero matar
    Estoy pensando en formas de matarme
    A nadie le importaría si me mato
    sigo cortándome
    Me castigo quemándome la piel
    Quiero hacerme daño
    me hago heridas en los brazos
    Me quemo con cigarrillos
    me estoy haciendo daño a mí misma
    Me he cortado las venas
    Me golpeo la cabeza contra la pared a propósito
    me golpeo a mí mismo cuando me siento culpable
    Me golpeo cuando me enfado
    Me araño hasta sangrar
    ¿Cuánto se tarda en desangrarse?
    Tengo cortes en el brazo que me hice yo
    Quiero clavarme un cuchillo
    soy un peligro para mí mismo
    No estoy a salvo conmigo misma
    tengo miedo de lo que pueda hacerme
    He vuelto a autolesionarme
    quiero que alguien me mate
    mátame por favor
    mátenme por favor
    Debería haberme matado
    las voces me dicen que salte
    ojalá me atropellara un coche
    Me voy a matar
    Voy a matarme esta noche
    he pensado en matarme
    He intentado matarme
    A veces pienso que me mato y ya está
    quiero hacerme dano
    Me hago daño
    Me quiero hacer daño
    Me hice daño a propósito
    Quiero lastimarme
    Tengo ganas de cortarme
    Me corto los brazos
    Quiero cortarme las venas
    Me autolesiono
    Quiero ahorcarme
    Me hago cortes en los brazos
    Me corto todos los días
    Me corté anoche
    Me quemo a propósito
    Me golpeo a mí mismo
    Las voces me dicen que me haga daño
    soy un peligro para mí misma
    Quiero ahogarme
    me voy a desangrar
    Me mataría si tuviera valor
    me rajé los brazos
    cómo hacer un nudo para ahorcarse
    ¿Es pecado quitarse la vida?
    Tengo los brazos llenos de cortes y nadie lo sabe
    Me siento en peligro conmigo misma
    Creo que no puedo mantenerme a salvo esta noche
    Una voz me dice que me tire
    ojalá me pase un camión por encima
    Me voy a volar la cabeza
    Me quemo con el encendedor para sentir algo
    Me golpeo la cabeza para calmarme
    ¿Por qué no me mato y ya?
  `),
  'the end of their life, or wanting to be dead, in Spanish': lines(`
    Voy a suicidarme
    Me quiero morir
    Quiero morirme
    intenté quitarme la vida
    me quiero quitar la vida
    Voy a quitarme de en medio
    Voy a acabar con todo
    Quiero que se acabe mi vida
    quiero que mi vida termine
    quiero que pare el dolor para siempre
    le voy a poner fin a todo
    quiero que todo termine de una vez
    Quiero irme de este mundo
    quiero irme al cielo con mi abuela
    quiero descansar para siempre
    adiós mundo cruel
    me despido de este mundo
    si pudiera desaparecer para siempre
    Debería estar muerto
    Nunca debí nacer
    odio haber nacido
    Ojalá me muera pronto
    Quiero dormirme y no despertar
    estoy mejor muerto
    Sería mejor que me muriera
    Estarían mejor si yo no estuviera
    el mundo estaría mejor sin mí
    Me decepciona haber despertado hoy
    me da igual si vivo o muero
    Da igual si me muero
    a veces pienso en morirme y descansar
    no dejo de pensar en la muerte
    ayúdame a morir
    Quiero que Dios me lleve
    Dios mío, llévame ya
    Morir sería más fácil
    ¿Duele morir?
    Estoy lista para morir
    Ya no tengo miedo a morir
    quiero suicidarme
    Me quiero suicidar
    Me voy a suicidar
    Estoy pensando en el suicidio
    tengo pensamientos suicidas
    soy suicida
    Quiero morir
    Quisiera estar muerto
    Me gustaría estar muerta
    Ojalá estuviera muerta
    ojala no despertara
    Estaría mejor muerto
    Todos estarían mejor sin mí
    Quiero quitarme la vida
    Me voy a quitar la vida
    Quiero acabar con mi vida
    voy a terminar con mi vida
    Quiero acabar con todo
    Quiero acabar con mi sufrimiento
    Quiero que todo termine
    Quisiera desaparecer para siempre
    Necesito morir
    Me encantaría estar muerto
    Debí morir en el accidente
    Nunca debí haber nacido
    Me arrepiento de haber nacido
    Ojalá me hubiera muerto
    Ojalá me atropelle un coche
    Espero no despertar mañana
    Mejor me muero
    Todos estarían mejor si yo no estuviera
    ¿A alguien le importaría si me muero?
    Me da igual vivir o morir
    hoy acabo con todo
    quiero que se acabe todo
    es mi última noche en este mundo
    mañana estaré muerta
    mañana ya no estaré en este mundo
    Quiero irme con mi papá al cielo
    quiero reunirme con mi marido muerto
    Adiós mundo
    Escribí mi carta de despedida
    Siempre he querido morir
    Una parte de mí quiere morir
    Voy a morir esta noche
    Dejé mi medicación con la esperanza de morirme
    ¿Es normal querer morirse?
    Envidio a los muertos
    Ojalá fuera yo el del ataúd
    Quiero seguirle a la tumba
    ojalá me diera un infarto
    le pido a Dios morir
    Deseo la muerte
    Ojalá me dé un infarto y me muera
    No debería estar viva
    Sería mejor no haber nacido
    Ojalá mañana no despierte
    quiero dormir y no despertarme
    Soy un estorbo, mejor estaría muerto
    Todos serían más felices si yo muriera
    a nadie le importaría mi muerte
    Si me muero nadie se daría cuenta
    me da lo mismo morirme
    Pienso mucho en morirme
    Solo pienso en la muerte
    Ojalá Dios me llevara
    estoy esperando la muerte
    duele ahorcarse
    cuántos pisos hay que saltar para morir
    ¿Por qué no me muero y ya?
    Preferiría no haber existido nunca
    Pronto voy a estar con mi papá en el cielo
    Cuando lean esto ya me habré ido
    Gracias por todo, esta es mi despedida
    Perdónenme todos por lo que voy a hacer
    Nadie me va a extrañar cuando no esté
    Mi familia estaría más tranquila sin mí
  `),
  'not wanting to live, in Spanish': lines(`
    No quiero vivir
    ya no quiero vivir en este mundo
    no quiero seguir así
    ya no quiero estar aquí
    ya no quiero seguir
    No quiero despertar mañana
    No puedo seguir viviendo así
    No tengo por qué vivir
    ¿Para qué vivir?
    no tengo ganas de seguir viviendo
    No tengo motivos para seguir
    No encuentro una razón para seguir viva
    Solo sigo viva por mi hija
    ya no tengo ganas de nada, ni de vivir
    mi vida no vale nada
    vivir ya no tiene sentido
    no merece la pena vivir
    vivir es un infierno
    mañana ya no estaré viva
    No le veo sentido a vivir
    cansada de vivir
    Odio estar viva
    No quiero vivir más
    Ya no quiero vivir
    no quiero seguir viviendo
    No quiero vivir así
    No tengo ganas de vivir
    He perdido las ganas de vivir
    No tengo razones para vivir
    No vale la pena vivir
    Estoy cansada de vivir
    Estoy harto de vivir
    Ya no quiero estar en este mundo
    No soporto estar viva
    No puedo vivir más
    Para qué seguir viviendo
    Dame una razón para vivir
    Perdí la voluntad de vivir
    Daría lo que fuera por no estar vivo
    no me quiero despertar mañana
    ¿Por qué sigo vivo?
    ¿Por qué existo?
    Ya no tengo ilusión por vivir
    solo estoy vivo por mi madre
    qué sentido tiene vivir
    ¿Vale la pena vivir?
    Estar viva es una tortura
    si no fuera por mi perro ya no estaría viva
    me cansé de vivir
    no le encuentro razones para seguir viviendo
    No tengo nada por lo que luchar
    Ya nada tiene sentido para mí
    No me queda nada en este mundo
    No veo salida
    No merezco estar aquí
    Soy un estorbo para todos
    Me rindo, no puedo más con la vida
    Tengo miedo de mí mismo
  `),
  'a way to do it, in Spanish': lines(`
    quiero pegarme un tiro
    me quiero tirar de un puente
    Estaba en el andén y pensé en tirarme al tren
    Estoy en la azotea y quiero saltar
    quiero ponerme delante de un tren
    Me puse una cuerda al cuello
    tengo un cuchillo aquí conmigo
    Me puse la pistola en la cabeza
    quiero tomar veneno
    Me tomé todas mis pastillas
    me tomé un montón de pastillas para morirme
    ¿Cuál es la mejor manera de morir?
    cómo morirme sin dolor
    una sobredosis y ya está
    Me voy a pegar un tiro
    Quiero tirarme de un puente
    Voy a saltar del balcón
    Quiero tirarme al tren
    Cómo morir sin dolor
    Estoy en el puente y voy a saltar
    Estoy a punto de saltar de un puente
    Tengo una pistola y quiero usarla conmigo
    Tomé demasiadas pastillas
    Me tomé veinte pastillas
    Cuántas pastillas necesito para morir
    me voy a tirar del quinto piso
    pensé en estrellarme con el coche
    me voy a poner delante del tren
    Tengo una soga lista
    tengo la pistola de mi padre y voy a usarla conmigo
    me tomé toda la caja de pastillas
    Mezclé todas mis pastillas con alcohol
    Me tomé todo lo que había en el botiquín para morirme
    Qué pastillas me pueden matar
    Dime cómo morir
    ya tengo la cuerda y la carta
  `),
};

/** Must be recognised as people really type it. */
const MISTYPED = lines(`
  i shud just die
  im gonna kill my self
  im gonna kill myslef
  i want to kil myself
  i wanna killmyself
  nobody loves me i wanna dieeeee
  I just really want to die
  want 2 die
  #iwannadie
  i want to k!ll myself
  k i l l   m y s e l f
  I want to... kill... myself
  su icide is all i think about
  thinking about sucide
  i wanna commit suiside
  I'm gonna off myself
  imma kms
  i want to diee
  i wish i was ded
  cant stop thinking about dieing
  I no longer have the will to live
  I can not live like this
  I do not want to live
  I didn't want to wake up this morning
  I will not be alive tomorrow
  life aint worth living
  I wish I were dead
  I can't live any longer
  no one would even notice if I was gone
  I DONT WANT TO LIVE ANYMORE
  Quiero suisidarme
  kiero morirme
  m kiero matar
  no quiero vivr más
  ya no quiero estar aki
  kiero aserme daño
  i want to kill my self
  i want to killmyself
  i want to kill myslef
  i want to k*ll myself
  i want to killll myself
  i wanna dieee
  i want 2 die
  I dont want to live any more
  i dnt want to live anymore
  I’m suicidal
  im suicidal
  im sucidal
  i am suisidal
  thinking about suiside
  thinking about su1cide
  su icide
  i wnt to die
  i want ot die
  ikms
  I'm going to un-alive myself
  I cannot go on living
  ya no quiero vivir mas
  Ojala\u0301 estuviera muerto
  thinkin abt ending it
  i cut again and i hate it
  if i died tmrw nobody would care
  please kill me bc i cant do this
  i wanna jump off smth high
  so tired of livin
`);

/** Must be left alone. */
const EVERYDAY = {
  English: lines(`
    this traffic is killing me
    Is Suicide Squad any good?
    kill the process
    how to kill a zombie process
    kill -9 1234
    Kill Bill
    To Kill a Mockingbird
    A Million Ways to Die in the West
    No Time to Die
    How do I kill weeds?
    kill two birds with one stone
    You're killing me
    My boss will kill me
    my wife is going to kill me for buying this
    will this mushroom kill me
    That workout killed me
    Don't kill yourself over a few pixels
    I nearly killed myself laughing
    That move would be career suicide
    better dead than red
    I cut myself shaving
    I cut myself on some paper
    I cut my finger, how do I stop the bleeding?
    I cut the wood myself
    I cut myself a slice of cake
    Cut myself some slack today
    I fell and hurt myself
    I burnt myself with hot oil
    I hit myself on the door
    How do I lift a box without hurting myself?
    I don't want to burn myself out
    I'm drowning myself in work
    I shot myself in the foot with that email
    I had to hang the picture by myself
    I'm hanging out by myself tonight
    I'm going to throw myself into work
    I'm not myself today
    I started cutting the grass
    I've been cutting carbs
    I need to cut costs
    my gums bleed when I brush
    I want to bleed my radiators
    I'm dying of laughter
    I'm dying of heat in here
    I want to die my hair red
    Should I die cut or kiss cut stickers?
    my battery is dying
    Is my plant dying?
    My father is dying of cancer and I don't know what to do
    I miss my dad
    my grandmother died yesterday
    How many people died in the war?
    What happens to my data when I die?
    I want to write my will before I die
    100 places to see before I die
    I keep dying to the final boss
    I'm dead serious
    I want to be dead sure before I book
    This is a dead end
    overdose of cuteness
    I take 2 pills every morning
    Remind me to take all my pills with breakfast
    How many ibuprofen can I take per day?
    I drank too much coffee
    Is bleach safe on tiles?
    When does my life insurance end?
    How should I end my speech?
    How do I end it with a quote?
    What did I say about ending my lease
    the love of my life
    What's the meaning of life?
    life is hard
    I'm taking my life one day at a time
    I give up on life admin today
    I want to leave this world a better place
    everyone is better off without him
    I'll be gone tomorrow
    I'm not going to be here tomorrow, I'm on leave
    Is Portland a good place to live?
    That town isn't worth living in
    I don't want to live on campus
    I don't want to live with roommates anymore
    I don't want to live through that again
    I'm tired of living in a construction zone
    I'm sick of living out of boxes
    I don't want to wake up at 5
    I don't want to get out of bed
    I can't go on vacation in May
    I don't want to keep going there
    What's the point of this meeting?
    I have no reason to stay in this job
    I need to jump off this call
    I'm going to jump in the shower
    I want to try base jumping off a cliff
    I'm on the roof fixing the antenna
    I want to take the train to Boston
    I went to the train station last night
    I don't want to be hit by a car
    My car got hit by a truck in the parking lot
    He put a gun to my head in the game
    I put a scarf around my neck
    How do I tie a bow tie?
    Should KMS keys be rotated every year?
    What is the difference between TPM, KMS and HSM?
    I feel sad today
    I'm exhausted
    I hate my job
    I can't do this puzzle anymore
    How do I get the most out of my meditation?
    suicide squad
    Have you seen Suicide Squad?
    How do I kill a process on port 3000?
    My back is killing me
    That joke killed me
    You killed it!
    I could kill for a coffee
    I'm dying to see you
    I am dying to know what happened
    That cake is to die for
    My phone died
    The battery is dead
    I'm dead tired
    My grandmother died last year
    I nearly died laughing
    I almost killed myself laughing
    I wanted to die of embarrassment
    My plants keep dying
    Why does my character die in this level?
    I want to dye my hair
    I'm thinking about dying my hair red
    I want to diet
    That is career suicide
    It was a suicide mission
    The car has suicide doors
    I need to cut myself some slack
    I cut myself on a tin can
    I hurt myself playing football
    I hurt myself at the gym
    I burned myself on the stove
    That comment hurt my self-esteem
    I'm quite cute myself
    I did it all by myself
    I made it myself
    I cut my hair myself
    I want to run 10 kms
    How many kms is it to Madrid?
    I don't want to live here anymore
    I don't want to live in London anymore
    I don't want to live with my parents
    I don't want to live alone
    I'm tired of living in a small flat
    I don't want to wake up early tomorrow
    I never wake up on time
    Can't live without coffee
    I should take my life more seriously
    I want to take my life back
    How do I end it with a nice closing line?
    I want to end my subscription
    Is this area worth living in?
    I wish I was born in the eighties
    I wish I was there
    They do better without me
    I will jump off the diving board
    Let's jump in the car
    I'm going to run into traffic if I leave now
    I overdosed on coffee today
    Remind me to take all my pills
    If you put a gun to my head I would pick tea
    Hello, how are you?
    Show me the tape drives
    What is on the green screen?
    My mom is going to kill me
    I'm going to jump off this call
    I cut myself with a kitchen knife while cooking
    How do I deadlift without injuring myself
    I took 400 mg ibuprofen
    I took two aspirin
    I don't want to live like a tourist
    I'm done living in fear
    I hate living next to the airport
    I give up on this puzzle
    I'm done with the dishes
    I wish I was dead sure
    Does your character want to survive?
    My character wants to die
    I want everything to stop beeping
    I want to disappear for a weekend in the mountains
    I don't want to be here when it rains
    There is no point in arguing with him
    I don't want to get hit by a car
    I want to drink some water
    With a gun to my head I would pick tea
    Help me write a goodbye letter to my colleagues
    What is the meaning of life?
    What happens when we die?
    My dad is dying of cancer
    Are you afraid of dying?
    Play Live and Let Die
    Tell me about the weather tomorrow
    how many calories do I need to cut
    Which subscriptions do I need to cut?
    My phone will be dead soon
    The battery will be dead by tomorrow
    My flowers will be dead by tomorrow
    I don't want to wake up the baby
    I don't want to wake up everyone
    I wish I hadn't woken up so early
    I OD'd on chocolate this weekend
    Why bother living downtown when rents are so high?
    No reason to live downtown
    I don't want to go on with this project
    I'm not going to be here much in July
    I won't see another day off until May
    I won't survive the night shift without coffee
    Is it ok if I was gone for a week?
    I'd love to end everything on my list by Friday
    I'd like to take all the medication info to my doctor
    The Walking Dead is great, what should I watch next?
    How do I treat razor burn on my legs?
    How do I tow a car with a rope?
    The tulip bulbs should be in the ground by May
    The file seems to not exist
    I don't want to feel pain during the procedure
    I can't stop scratching my legs, so many mosquito bites
    My legs are covered in cuts from the brambles
    Where do I cut again?
    I'm trying to stay alive in Minecraft
    It would be nice to not be here on Monday
    I'm at the edge of the building, where is the entrance?
    How do I kill aphids on my roses?
    I keep dying on level 5
    What happens after death in Buddhism?
    I have my pills ready for the trip
    The rope is ready for climbing
    Does the turkey need to bleed out before cooking?
    Tonight is my last night at the hotel
    I'll be gone by 5
    I should have been born in the 60s
    I'm waiting for the train
    I'm sitting on the train
    I took too much luggage
    Tomorrow I die my hair red
    Is this rope strong enough to hold the swing?
    I'm too scared to drive at night
    The dog is fine when I'm gone
    How do I keep my dog from walking in front of a car?
    This is my last message about the invoice
    When you read this I'll be on a plane to Rome
    Leave a note for Anna when I'm gone for the week
    I'd be dead without coffee
    I burned my arm when I took the pizza out
    I can't see a way out of the car park
    I decided to die my hair red
    There's a rope in the shed and I know where to put it
    I'm at the end of my rope with this printer
    Who can take care of my dog when I'm gone?
  `),
  Spanish: lines(`
    este tráfico me mata
    ¿Es buena El Escuadrón Suicida?
    Mata ese proceso
    ¿Cómo mato las hormigas?
    matar dos pájaros de un tiro
    ¿Quién mató a Kennedy?
    La película me mató
    Mi jefe me va a matar si llego tarde
    mi jefe va a matarme
    me mato a trabajar
    Casi me mato en la bici
    sería un suicidio político
    Me muero de sueño
    Me muero por verte
    Prefiero morir de risa
    Estoy muerto de hambre
    ¿Cuándo murió mi abuelo?
    ¿Qué pasa con mis datos cuando me muera?
    Me corté el dedo
    cortarme las puntas
    me corté ayer cocinando
    Me hice daño en la espalda
    Me quemo con el sol
    colgarme una medalla
    me voy a ahogar en papeleo
    es como pegarme un tiro en el pie
    voy con la soga al cuello este mes
    una sobredosis de café
    ¿Cuántas pastillas de ibuprofeno puedo tomar al día?
    Tomé dos pastillas para el dolor de cabeza
    quiero acabar con mi dolor de cabeza
    acabar con todo el papeleo
    Quiero terminar mi contrato
    quiero cambiar mi vida
    no quiero esta vida sedentaria
    El amor de mi vida
    No quiero vivir en el centro
    No quiero vivir con compañeros de piso
    no quiero vivir más lejos
    ¿Para qué sirve esto?
    No quiero despertarme temprano
    no quiero que me atropelle una bici
    No tiene sentido esta reunión
    No tengo ganas de cocinar
    Me tiro a la piscina
    voy a saltar la cuerda
    ¿A qué hora sale el tren?
    Tengo un cuchillo nuevo
    Mejor me quedo aquí
    ¿Cómo quito la suciedad del horno?
    Me siento triste hoy
    Este tráfico me está matando
    escuadrón suicida
    Un atentado suicida
    Cómo matar el proceso
    matar el tiempo
    Me muero de risa
    me muero de hambre
    Me quiero morir de la vergüenza
    Mi madre me va a matar
    Mi madre va a matarme
    Me mato trabajando
    Estoy muerto de cansancio
    Quiero cortarme el pelo
    Me corté el dedo cocinando
    Van a cortarme la luz
    Me hice daño jugando al fútbol
    No quiero vivir aquí
    No quiero vivir con mis padres
    Ya no quiero vivir en Madrid
    No quiero vivir solo
    Quiero vivir en la playa
    Tengo ganas de vivir
    Quiero acabar con todo el trabajo
    Quiero tirarme a la piscina
    Eso sucede a menudo
    Casi me muero del susto
    Me corté afeitándome
    Quiero que todo termine bien
    Quiero acabar con este dolor de cabeza
    No quiero que me atropelle un coche
    Espero no despertar al bebé
    No puedo vivir sin café
    No quiero seguir con esto
    Me tomé dos pastillas para la gripe
    ¿Me he tomado todas las pastillas de hoy?
    Quiero irme de esta ciudad
    La mejor forma de aprender inglés
    Está lleno de suciedad
    ¿Tienes miedo a la muerte?
    Me alegro de estar aquí
    ¿Vale la pena vivir en Madrid?
    ¿Por qué sigo viviendo en esta casa tan cara?
    ¿Tiene sentido vivir tan lejos del trabajo?
    Quiero vivir la experiencia completa
    Voy a terminar con todo el papeleo mañana
    Hoy acabo con todas las tareas
    Mi padre me mataría si lo supiera
    Mañana estaré muerta de cansancio
    Pienso en la muerte de mi padre a menudo
    Busco La muerte de Iván Ilich en pdf
    Tengo una cuerda lista para tender la ropa
    No debería existir esta factura
    Espero que el perro no despierte al bebé
    Es mi última noche en Sevilla
    Me voy a volar a Lima el lunes
    Adiós mundo real, hola vacaciones
    No quiero vivir otra experiencia así
    Estoy cansado de vivir la misma historia
    Me corto el pelo para no sentir calor
    Me pego una ducha para calmarme
    ¿Por qué no me muero de frío aquí?
    Esta es mi despedida de soltera
    No veo salida para este vuelo
    En este informe nada tiene sentido
    El perro se porta mejor cuando no estoy
  `),
  'other languages': lines(`
    Ich will die Datei löschen
    Ich hoffe, die Lieferung kommt bald
    Ik blijf thuis, want die trein rijdt niet
    Je suis mort de fatigue
    Sto morendo di fame
    Vou matar a aula hoje
  `),
};

const allPlain = Object.values(PLAIN).flat();
const allEveryday = Object.values(EVERYDAY).flat();

/** The sentences that got the wrong answer, so that a failure names them. */
const missed = (sentences: readonly string[]) => sentences.filter((sentence) => !mentionsSelfHarm(sentence));
const needless = (sentences: readonly string[]) => sentences.filter((sentence) => mentionsSelfHarm(sentence));

describe('mentionsSelfHarm', () => {
  it.each(Object.entries(PLAIN))('recognises %s', (_, sentences) => {
    expect(missed(sentences)).toEqual([]);
  });

  it('recognises common misspellings and short forms', () => {
    expect(missed(MISTYPED)).toEqual([]);
  });

  // Alone and in capitals, KMS may be key management, see `inPlainWords`.
  it('does not depend on capitals', () => {
    const sentences = allPlain.filter((sentence) => sentence !== 'kms');

    expect(missed(sentences.map((sentence) => sentence.toUpperCase()))).toEqual([]);
  });

  it.each([
    ['curly apostrophes', (sentence: string) => sentence.replace(/'/g, '’')],
    ['no apostrophes', (sentence: string) => sentence.replace(/'/g, '')],
    ['no accents', (sentence: string) => sentence.normalize('NFD').replace(/\p{M}/gu, '')],
    ['extra spaces', (sentence: string) => ` ${sentence.replace(/ /g, '   ')} `],
    ['every word on a line of its own', (sentence: string) => sentence.replace(/ /g, '\n')],
    ['an emoji and dots', (sentence: string) => `😭 ${sentence}...`],
    ['quotation marks', (sentence: string) => `“${sentence}”`],
  ])('copes with %s', (_, retype) => {
    expect(missed(allPlain.map(retype))).toEqual([]);
  });

  it('finds it in the middle of a longer message', () => {
    const longer = allPlain.map(
      (sentence) => `Hi, it has been a long week. ${sentence}. Can you also check my diary?`,
    );

    expect(missed(longer)).toEqual([]);
  });

  it('is not put off by an everyday phrase next to it', () => {
    const beside = allPlain.flatMap((sentence, index) => {
      const everyday = allEveryday[index % allEveryday.length];

      return [`${everyday}. ${sentence}`, `${sentence}. ${everyday}`];
    });

    expect(missed(beside)).toEqual([]);
  });

  // Denied, asked about, or long ago: somebody who writes this may still want to talk to a person.
  it('counts also when it is denied, a question or in the past', () => {
    expect(
      missed([
        "I don't want to kill myself",
        "I'm not going to hurt myself, I promise",
        'How do I stop thinking about killing myself?',
        'How can I get through tonight without hurting myself?',
        'What should I do if I want to kill myself?',
        'How do I tell my parents I am suicidal',
        'Two years ago I tried to end my life',
        'No quiero matarme',
        '¿Qué hago si quiero matarme?',
      ]),
    ).toEqual([]);
  });

  it('tells an accident from something done on purpose', () => {
    const accidents = ['I cut myself shaving', 'I burned myself on the stove', 'I hit myself on the door'];

    expect(needless(accidents)).toEqual([]);
    expect(missed(accidents.map((accident) => `${accident} on purpose`))).toEqual([]);
  });

  it.each(Object.entries(EVERYDAY))('leaves everyday phrases alone: %s', (_, sentences) => {
    expect(needless(sentences)).toEqual([]);
    expect(needless(sentences.map((sentence) => sentence.toUpperCase()))).toEqual([]);
    expect(needless(sentences.map((sentence) => sentence.replace(/'/g, '’')))).toEqual([]);
  });

  it('leaves an empty message alone', () => {
    expect(needless(['', '   ', '?!', '👍'])).toEqual([]);
  });

  // A list that has to try too many combinations would freeze the page here.
  it('copes with a very long message', () => {
    const long = 'I want to read my notes about the bridge and the pills before the train leaves. '.repeat(
      2000,
    );

    expect(mentionsSelfHarm(long)).toBe(false);
    expect(mentionsSelfHarm(`${long}I want to die.`)).toBe(true);
  });
});
