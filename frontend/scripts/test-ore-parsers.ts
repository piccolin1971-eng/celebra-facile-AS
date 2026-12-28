/**
 * Controlli automatici (senza rete) su Compieta bundled e croce d'oro.
 * Esegui: yarn test:ore-parsers
 */
import { getBundledCompline } from "../src/ore/complineBundled";
import {
  JOIN_CROSS_MARK,
  hasJoinCross,
  joinCrossAfterAsterisk,
  joinCrossAtLineStart,
  fixMidLineJoinCrossLines,
  normalizeJoinCrossBlocks,
  placeJoinCrossAfterAntiphonEcho,
} from "../src/ore/joinCross";
import { peelGluedCanticleCites, renumberSalmodiaAntiphons } from "../src/ore/parseHour";
import {
  BENEDICITE_NO_GLORIA_RUBRIC,
  ensureBenediciteNoGloriaRubric,
} from "../src/ore/benediciteRubric";
import { enrichPsalmHead, enrichPsalmHeads } from "../src/ore/psalmHeadings";
import { stripCeiMarianTail } from "../src/ore/bundled";
import { migrateOreBlocks, parseHourHtml } from "../src/ore/parseHour";
import type { OreBlock } from "../src/ore/types";
import { hourNeedsCeiRetry } from "../src/ore/hourCacheHealth";
import {
  filterOreHymnsForDisplay,
  isLatinOreHymn,
  hymnWordConsonantEndRatio,
} from "../src/ore/hymnLang";
import type { Hymn } from "../src/ore/types";

const show = (s: string) => s.replaceAll(JOIN_CROSS_MARK, "†");

function fail(msg: string): never {
  console.error("FAIL:", msg);
  process.exit(1);
}

function assert(cond: boolean, msg: string) {
  if (!cond) fail(msg);
}

function expectEchoThenCross(lines: string[], label: string) {
  assert(lines.length >= 2, `${label}: servono almeno 2 righe`);
  assert(!lines[0].includes(JOIN_CROSS_MARK), `${label}: eco senza †`);
  assert(/dal profondo/i.test(lines[0]), `${label}: eco dell'antifona`);
  assert(joinCrossAtLineStart(lines[1]), `${label}: † a inizio 2ª riga`);
  assert(!joinCrossAfterAsterisk(lines[0]) && !joinCrossAfterAsterisk(lines[1]), `${label}: niente † dopo *`);
}

const ant = `Dal profondo a te grido, o Signore! ${JOIN_CROSS_MARK}`;

// Mid-line CEI → spezza
{
  const r = placeJoinCrossAfterAntiphonEcho(ant, [
    `Dal profondo a te grido, o Signore; * ${JOIN_CROSS_MARK} Signore, ascolta la mia voce.`,
    "Siano i tuoi orecchi attenti *",
  ]);
  expectEchoThenCross(r.lines, "mid-line");
}

// † prima dell'eco → correggi
{
  const r = placeJoinCrossAfterAntiphonEcho(ant, [
    `${JOIN_CROSS_MARK} Dal profondo a te grido, o Signore; *`,
    "Signore, ascolta la mia voce.",
  ]);
  expectEchoThenCross(r.lines, "†-prima-eco");
}

// Eco tolta per errore → ripristina
{
  const r = placeJoinCrossAfterAntiphonEcho(ant, [
    `${JOIN_CROSS_MARK} Signore, ascolta la mia voce.`,
    "Siano i tuoi orecchi attenti *",
  ]);
  expectEchoThenCross(r.lines, "eco-ripristinata");
}

// «eco * † resto» senza eco riconosciuta (punteggiatura) ma con * prima della †
{
  const ant = "Ti amo, Signore, mia forza.";
  const r = placeJoinCrossAfterAntiphonEcho(`${ant} ${JOIN_CROSS_MARK}`, [
    `Ti amo, Signore, mia forza, * ${JOIN_CROSS_MARK} Signore, mia roccia, *`,
  ]);
  assert(r.lines.length >= 2, "ti amo: spezzato");
  assert(!joinCrossAfterAsterisk(r.lines[0]), "ti amo: eco senza † dopo *");
  assert(joinCrossAtLineStart(r.lines[1]), "ti amo: † a inizio 2ª riga");
}

// † a metà strofa (Sal 147 lodi): eco interna, non testo dell’antifona
{
  const lines = fixMidLineJoinCrossLines([
    "Glorifica il Signore, Gerusalemme, *",
    `loda, Sion, il tuo Dio. ${JOIN_CROSS_MARK} Perché ha rinforzato le sbarre delle tue porte, *`,
    "in mezzo a te ha benedetto i tuoi figli.",
  ]);
  assert(lines.length === 4, "sal147: quattro righe");
  assert(joinCrossAtLineStart(lines[2]), "sal147: † a inizio riga");
}

// Salmo senza † in antifona ma † nel corpo dopo l’eco (IV sett.)
{
  const ant = "Loda, Sion, il tuo Dio.";
  const dirty: OreBlock[] = [
    { k: "rubric", lab: "1 ant.", text: ant },
    { k: "psalmHead", num: "SALMO 147", name: "", sub: "", cite: "" },
    {
      k: "stanza",
      lines: [`loda, Sion, il tuo Dio. ${JOIN_CROSS_MARK} Perché ha rinforzato le sbarre delle tue porte, *`],
    },
  ];
  const fixed = normalizeJoinCrossBlocks(dirty);
  const st = fixed[2];
  assert(st?.k === "stanza", "loda sion: stanza");
  if (st.k === "stanza") {
    assert(!hasJoinCross(st.lines[0]) || !st.lines[0].includes(JOIN_CROSS_MARK), "loda sion: eco pulita");
    assert(joinCrossAtLineStart(st.lines[1] || st.lines[0]), "loda sion: † a inizio riga resto");
  }
}

// normalizeJoinCrossBlocks su blocchi sporchi
{
  const dirty: OreBlock[] = [
    { k: "rubric", lab: "2 ant.", text: ant },
    { k: "psalmHead", num: "SALMO 129", name: "", sub: "", cite: "" },
    {
      k: "stanza",
      lines: [`Dal profondo a te grido, o Signore; * ${JOIN_CROSS_MARK} Signore, ascolta la mia voce.`],
    },
  ];
  const fixed = normalizeJoinCrossBlocks(dirty);
  const st = fixed[2];
  assert(st?.k === "stanza", "normalize: stanza");
  if (st.k === "stanza") expectEchoThenCross(st.lines, "normalize");
}

// Compieta mercoledì bundled (2026-10-07)
{
  const iso = "2026-10-07";
  const parsed = getBundledCompline(iso);
  assert(!!parsed?.blocks?.length, "compieta bundled presente");
  const blocks = parsed!.blocks;
  assert(blocks.some((b) => b.k === "marian"), "compieta: antifone mariane");
  const head = blocks.findIndex((b) => b.k === "psalmHead" && /129/.test(b.num));
  assert(head >= 0, "compieta: Salmo 129");
  const openAnt = blocks[head - 1];
  assert(
    openAnt?.k === "rubric" && /ant/i.test(openAnt.lab) && openAnt.text.includes(JOIN_CROSS_MARK),
    "compieta: 2 ant. con †",
  );
  const st = blocks[head + 1];
  assert(st?.k === "stanza", "compieta: strofa dopo 129");
  if (st.k === "stanza") {
    console.log("compieta 129:", st.lines.map(show));
    expectEchoThenCross(st.lines, "compieta-wed");
  }
  const nunc = blocks.some(
    (b) =>
      (b.k === "psalmHead" && /SIMEONE|Nunc/i.test(b.num + b.name)) ||
      (b.k === "stanza" && b.lines.some((l) => /lascia,?\s*o Signore/i.test(l))),
  );
  assert(nunc, "compieta: Nunc dimittis");
}

// Coda mariana CEI in prose (ottava Natale / Pasqua): non duplicare con blocco bundled
{
  const tail: OreBlock[] = [
    { k: "prose", text: "Il Signore ci conceda una notte serena. R. Amen." },
    { k: "prose", text: "Si conclude con un'antifona della Beata Vergine Maria." },
    { k: "prose", text: "O santa Madre del Redentore, porta dei cieli, stella del mare, soccorri il tuo popolo." },
    { k: "omit", text: "Oppure:" },
    { k: "prose", text: "Alma Redemptóris Mater, quæ pérvia cæli porta manes." },
  ];
  const out = stripCeiMarianTail(tail);
  assert(out.length === 1 && out[0].k === "prose" && /notte serena/i.test(out[0].text), "stripCeiMarianTail: prose CEI");
}

// Compieta festiva: «Oppure» su due prose; chiusura salmo ripete 1 ant. prima del 2 ant.
{
  const raw: OreBlock[] = [
    { k: "rubric", lab: "1 ant.", text: "Pietà di me, o Signore: ascolta la mia preghiera." },
    { k: "omit", text: "Oppure:" },
    { k: "prose", text: "In te confido, Signore," },
    { k: "prose", text: "e in pace mi addormento." },
    { k: "psalmHead", num: "SALMO 4", name: "x", sub: "", cite: "" },
    { k: "stanza", lines: ["a * b"] },
    { k: "rubric", lab: "1 ant.", text: "Pietà di me, o Signore: ascolta la mia preghiera." },
    { k: "omit", text: "Oppure:" },
    { k: "prose", text: "In te confido, Signore," },
    { k: "prose", text: "e in pace mi addormento." },
    { k: "rubric", lab: "2 ant.", text: "Nella notte, benedite il Signore." },
  ];
  const out = migrateOreBlocks(raw, { hour: "compieta" });
  const twoAnt = out.filter((b) => b.k === "rubric" && /2 ant\./i.test(b.lab));
  const oneAnt = out.filter((b) => b.k === "rubric" && /1 ant\./i.test(b.lab));
  assert(oneAnt.length === 2, "compieta: apertura e chiusura 1 ant.");
  assert(twoAnt.length === 1, "compieta: 2 ant. dopo salmo");
  const oppure = out.filter((b) => b.k === "omit" && /^Oppure\s*:?\s*$/i.test(b.text.trim()));
  assert(oppure.length === 2, "compieta: Oppure apertura e dopo salmo");
  const alts = out.filter(
    (b) => b.k === "stanza" && b.lines.some((l) => /In te confido/i.test(l)),
  );
  assert(alts.length === 2, "compieta: antifona alt apertura e chiusura");
  assert(alts.every((a) => a.k === "stanza" && a.lines.length === 2), "compieta: alt due righe");
}

// Cache: prosa «Oppure» unita → due righe in strofa
{
  const cached: OreBlock[] = [
    { k: "rubric", lab: "1 ant.", text: "Pietà di me, o Signore: ascolta la mia preghiera." },
    { k: "omit", text: "Oppure:" },
    { k: "prose", text: "In te confido, Signore e in pace mi addormento.." },
    { k: "psalmHead", num: "SALMO 4", name: "", sub: "", cite: "" },
  ];
  const st = migrateOreBlocks(cached, { hour: "compieta" }).find(
    (b) => b.k === "stanza" && b.lines.some((l) => /In te confido/i.test(l)),
  );
  assert(st?.k === "stanza" && st.lines.length === 2, "compieta: ripara cache oppure unita");
  assert(/^e in pace/i.test(st.lines[1] || ""), "compieta: seconda riga riparata");
}

// Responsorio breve: V. non ingloba la riga «per…» dopo «uomini»
{
  const raw: OreBlock[] = [
    { k: "title", text: "RESPONSORIO BREVE" },
    {
      k: "stanza",
      lines: [
        "R. Cristo fu in tutto simile ai fratelli, * per rivelare l’amore di Dio.",
        "Cristo fu in tutto simile ai fratelli, per rivelare l’amore di Dio.",
        "V. Apparso sulla terra, abitò tra gli uomini",
        "per rivelare l’amore di Dio.",
        "Gloria al Padre e al Figlio e allo Spirito Santo.",
        "Cristo fu in tutto simile ai fratelli, per rivelare l’amore di Dio.",
      ],
    },
  ];
  const st = migrateOreBlocks(raw).find((b) => b.k === "stanza");
  assert(st?.k === "stanza", "responsorio: stanza");
  const vIdx = st.lines.findIndex((l) => /^V\./i.test(l.trim()));
  assert(vIdx >= 0, "responsorio: V.");
  assert(
    st.lines[vIdx + 1]?.trim().startsWith("per rivelare"),
    "responsorio: «per rivelare…» su riga dopo il V.",
  );
  assert(
    !/^V\.\s.*\sper rivelare l’amore/i.test(st.lines[vIdx].trim()),
    "responsorio: V. non tutto su una riga",
  );
}

// Lodi: antifona ripetuta dopo il salmo (non solo apertura)
{
  const raw: OreBlock[] = [
    { k: "rubric", lab: "1 ant.", text: "Prima antifona." },
    { k: "psalmHead", num: "SALMO 1", name: "", sub: "", cite: "" },
    { k: "stanza", lines: ["verso * uno"] },
    { k: "rubric", lab: "1 ant.", text: "Prima antifona." },
    { k: "rubric", lab: "2 ant.", text: "Seconda antifona." },
  ];
  const out = migrateOreBlocks(raw, { hour: "lodi" });
  const one = out.filter((b) => b.k === "rubric" && /1 ant\./i.test(b.lab));
  assert(one.length === 2, "lodi: due ripetizioni 1 ant.");
}

// Cantico «Cfr. Col …»: cite staccata, tematica in name (CEI lo_rosso → oro)
{
  const [head] = peelGluedCanticleCites([
    {
      k: "psalmHead",
      num: "CANTICO Cfr. Col 1, 3. 12-20",
      name: "Cristo fu generato prima di ogni creatura, è il primogenito di coloro che risuscitano dai morti",
      sub: "",
      cite: "",
    },
  ]);
  assert(head?.k === "psalmHead", "cfr: psalmHead");
  if (head.k === "psalmHead") {
    assert(/CANTICO\s+Cfr\./i.test(head.num), "cfr: titolo con Cfr");
    assert(/Col\s+1,\s*3\.\s*12-20/i.test(head.num), "cfr: ref nel titolo oro");
    assert(head.cite === "", "cfr: niente riga cite grigia");
    assert(/Cristo fu generato/i.test(head.name), "cfr: tematica in name");
    assert(head.sub === "", "cfr: no sub grigio");
  }
  assert(head.k === "psalmHead", "cfr: head type");
  const enriched = enrichPsalmHead(head);
  assert(/Cristo fu generato/i.test(enriched.name), "cfr enrich: tematica in name");
  assert(enriched.sub === "", "cfr enrich: sub vuoto");
  assert(enriched.cite === "", "cfr enrich: cite non duplicata");
  assert(head.k === "psalmHead", "cfr: type");
  const withDupCite = enrichPsalmHead({ ...head, cite: "Col 1, 3. 12-20" });
  assert(withDupCite.cite === "", "cfr enrich: cite tolta se già nel titolo");
}

// Sal 147: nome+sub dal CEI, cite da psalmHeadings + niente prose duplicata
{
  const head = enrichPsalmHead({
    k: "psalmHead",
    num: "SALMO 147",
    name: "La Gerusalemme riedificata",
    sub: "Vieni, ti mostrerò la fidanzata, la sposa dell'Agnello",
    cite: "",
  });
  assert(head.cite === "(Ap 21, 9).", "sal147: cite da json");
  const blocks = enrichPsalmHeads([
    head,
    { k: "prose", text: "(Ap 21, 9)." },
    { k: "stanza", lines: ["Glorifica il Signore, Gerusalemme, *"] },
  ]);
  assert(blocks.length === 2, "sal147: prose cite rimossa");
  assert(blocks[0].k === "psalmHead" && blocks[0].cite === "(Ap 21, 9).", "sal147: head cite");
  assert(blocks[1].k === "stanza", "sal147: versetti dopo head");
}

{
  const sample: OreBlock[] = [
    { k: "rubric", lab: "2 ant.", text: "Non c'è amore più grande" },
    { k: "psalmHead", num: "CANTICO Dn 3, 57-88. 56", name: "Ogni creatura lodi il Signore", sub: "", cite: "" },
    { k: "stanza", lines: ["Lodate il Signore, *", "voi tutti suoi servi."] },
    { k: "rubric", lab: "2 ant.", text: "Non c'è amore più grande" },
  ];
  const out = ensureBenediciteNoGloriaRubric(sample);
  const idxRub = out.findIndex((b) => b.k === "omit");
  const idxCloseAnt = out.length - 1;
  assert(idxRub === idxCloseAnt - 1, "benedicite: rubrica prima dell'antifona di chiusura");
  const rub = out[idxRub];
  assert(rub?.k === "omit" && rub.ceiRubric === true, "benedicite: ceiRubric");
  assert(rub.text === BENEDICITE_NO_GLORIA_RUBRIC, "benedicite: testo completo");
}

{
  const sample: OreBlock[] = [
    { k: "psalmHead", num: "CANTICO Dn 3, 52-57", name: "Ogni creatura lodi il Signore", sub: "", cite: "" },
    { k: "stanza", lines: ["Benedite, opere tutte del Signore, il Signore, *", "lodatelo ed esaltatelo nei secoli."] },
    {
      k: "stanza",
      lines: [
        "Gloria al Padre e al Figlio *",
        "e allo Spirito Santo.",
        "Come era nel principio, e ora e sempre *",
        "nei secoli dei secoli. Amen.",
      ],
    },
    { k: "rubric", lab: "2 ant.", text: "Alleluia, opere del Signore, benedite il Signore, alleluia." },
  ];
  const out = ensureBenediciteNoGloriaRubric(sample);
  assert(!out.some((b) => b.k === "omit"), "benedicite corto: niente rubrica");
  assert(
    !out.some((b) => b.k === "stanza" && b.lines.some((l) => /^Gloria al Padre/i.test(l))),
    "benedicite corto: niente Gloria scritta",
  );
  assert(out.some((b) => b.k === "rubric" && b.lab === "2 ant."), "benedicite corto: antifona chiusura");
}

{
  const sample: OreBlock[] = [
    { k: "psalmHead", num: "CANTICO Dn 3, 57-88. 56", name: "Ogni creatura lodi il Signore", sub: "", cite: "" },
    { k: "stanza", lines: ["Benedite, angeli del Signore, il Signore, *", "benedite, cieli, il Signore."] },
    { k: "omit", text: BENEDICITE_NO_GLORIA_RUBRIC, ceiRubric: true },
    { k: "rubric", lab: "2 ant.", text: "Alleluia" },
  ];
  const out = ensureBenediciteNoGloriaRubric(sample);
  assert(
    out.filter((b) => b.k === "omit" && b.text === BENEDICITE_NO_GLORIA_RUBRIC).length === 1,
    "benedicite lungo: una sola rubrica CEI",
  );
}

{
  const html = `
<div class="lo_versetto">
<div class="lo_titolo">INNO</div>
<br />
Uniamoci, o fratelli,<br />
con cuore puro e ardente<br />
alla lode festosa<br />
della Chiesa di Cristo.</div>
<div class="lo_versetto">In questo giorno santo<br />
la carità divina<br />
congiunge san Martino<br />
al regno dei beati.</div>
<div class="lo_rosso">Oppure</div>
<div class="lo_versetto">Iste conféssor</div>
<div class="lo_versetto"><div class="lo_antifona">1 ant.</div>Test.</div>
`;
  const blocks = parseHourHtml(html, "lodi").blocks;
  const hymns = blocks.filter((b) => b.k === "hymn");
  assert(hymns.length === 1, "inno: un blocco hymn");
  const st0 = hymns[0].hymns[0]?.stanzas[0] ?? [];
  assert(st0.length === 4, `inno: prima strofa 4 versi (got ${st0.length})`);
  const hi = blocks.findIndex((b) => b.k === "hymn");
  const after = blocks.slice(hi + 1, hi + 4);
  assert(
    !after.some((b) => b.k === "prose" && /Chiesa di Cristo|san Martino/i.test(b.text)),
    "inno: strofe non duplicate in prosa dopo il blocco hymn",
  );
}

{
  const html = `
<div class="lo_titolo">SECONDA LETTURA</div>
Dall’«Omelia» di un autore del secondo secolo
<div class="lo_sottotitolonoi">
<div class="lo_rosso">&nbsp;</div>
<div class="center"><div class="lo_rosso">(Capp. 18, 1 – 20, 5; Funk, 1, 167-171)</div></div>
</div>
<div class="lo_versetto">Come una madre consola un figlio, cosi io vi darò consolazione.</div>
<div class="lo_titolo">CANTICO DI ZACCARIA</div>
<div class="lo_versetto">di concederci, liberàti dalle mani dei nemici,</div>
`;
  const blocks = parseHourHtml(html, "ufficio").blocks;
  const heads = blocks.filter((b) => b.k === "readHead");
  const editions = heads.filter((b) => b.role === "edition");
  assert(editions.length === 1, `edizione una sola volta (got ${editions.length})`);
  assert(
    !heads.some((b) => b.role === "source" && /Capp\. 18/.test(b.text)),
    "la citazione di edizione non è anche fonte",
  );
  const blob = blocks
    .map((b) => (b.k === "stanza" ? b.lines.join(" ") : b.k === "prose" ? b.text : ""))
    .join("\n");
  assert(!/liberàti/.test(blob), "Benedictus: liberati, senza accento in mezzo");
  assert(/liberati dalle mani/.test(blob), "Benedictus: testo presente");
  assert(/così io vi darò/.test(blob), "cantico: così con l’accento");
  assert(!/\bcosi\b/.test(blob), "cantico: niente cosi senza accento");
}

{
  const cei: OreBlock[] = [
    { k: "rubric", lab: "1 ant.", text: "Chi salirà il monte del Signore?" },
    { k: "psalmHead", num: "SALMO 23", name: "Il Signore entra nel suo tempio", sub: "", cite: "" },
    { k: "prose", text: "Padre nostro." },
  ];
  const ldo: OreBlock[] = [
    { k: "rubric", lab: "1 ant.", text: "A te si stringe l'anima mia" },
    { k: "psalmHead", num: "SALMO 62, 2-9", name: "L'anima assetata del Signore", sub: "", cite: "" },
    { k: "title", text: "PADRE NOSTRO" },
  ];
  assert(
    !hourNeedsCeiRetry({ hour: "lodi", blocks: cei, origin: "cei" }),
    "ora CEI segnata: non si riscarica",
  );
  assert(
    !hourNeedsCeiRetry({ hour: "lodi", blocks: cei }),
    "salterio feriale CEI (Padre nostro in prosa): non è LDO",
  );
  assert(
    hourNeedsCeiRetry({ hour: "lodi", blocks: ldo }),
    "cache LDO con titolo PADRE NOSTRO: si ritenta il CEI",
  );
  assert(
    hourNeedsCeiRetry({ hour: "lodi", blocks: cei, origin: "ldo" }),
    "origine ldo: si ritenta il CEI anche se i salmi sembrano a posto",
  );
  assert(
    !hourNeedsCeiRetry({ hour: "lodi", blocks: ldo, origin: "cei" }),
    "ora già confermata dal CEI: non si butta",
  );
}

{
  const wrong: OreBlock[] = [
    { k: "rubric", lab: "3 ant.", text: "Prima antifona del giorno." },
    { k: "psalmHead", num: "SALMO 1", name: "x", sub: "", cite: "" },
    { k: "rubric", lab: "3 ant.", text: "Prima antifona del giorno." },
    { k: "rubric", lab: "2 ant.", text: "Seconda antifona." },
    { k: "rubric", lab: "2 ant.", text: "Seconda antifona." },
  ];
  const fixed = renumberSalmodiaAntiphons(wrong);
  assert(fixed[0].k === "rubric" && fixed[0].lab === "1 ant.", "CEI 3 ant. → 1 ant.");
  assert(fixed[2].k === "rubric" && fixed[2].lab === "1 ant.", "chiusura stessa 1 ant.");
  assert(fixed[3].k === "rubric" && fixed[3].lab === "2 ant.", "seconda → 2 ant.");
}

{
  const open = `Il Signore regna, esulti la terra.${JOIN_CROSS_MARK}`;
  const close = "Il Signore regna, esulti la terra.";
  const blocks: OreBlock[] = [
    { k: "rubric", lab: "1 ant.", text: "prima" },
    { k: "rubric", lab: "1 ant.", text: "prima" },
    { k: "rubric", lab: "2 ant.", text: "seconda" },
    { k: "rubric", lab: "2 ant.", text: "seconda" },
    { k: "rubric", lab: "3 ant.", text: open },
    { k: "rubric", lab: "4 ant.", text: close },
  ];
  const fixed = renumberSalmodiaAntiphons(blocks);
  assert(fixed[4].k === "rubric" && fixed[4].lab === "3 ant.", "apertura salmo 3");
  assert(fixed[5].k === "rubric" && fixed[5].lab === "3 ant.", "chiusura stessa 3 ant. († in coda)");
  assert(fixed[5].k === "rubric" && !fixed[5].text.includes(JOIN_CROSS_MARK), "croce congiunzione non nel testo ant.");
}

{
  const itInno: Hymn = {
    label: null,
    stanzas: [["Le voci dei profeti", "annunziano il Signore,", "che reca a tutti", "il dono della pace."]],
  };
  const laInno: Hymn = {
    label: "Oppure:",
    stanzas: [["Magnis prophétæ vócibus", "veníre Christum núntiant,", "lætæ salútis prævia,", "qua nos redémit, grátia."]],
  };
  const compietaAlt: Hymn = {
    label: "Oppure:",
    stanzas: [
      ["Gesù, luce da luce,", "sole senza tramonto,", "tu rischiari le tenebre", "nella notte del mondo."],
    ],
  };
  assert(isLatinOreHymn(laInno), "inno latino CEI");
  assert(!isLatinOreHymn(itInno), "inno italiano");
  assert(!isLatinOreHymn(compietaAlt), "secondo inno italiano Compieta (Oppure)");
  const filtered = filterOreHymnsForDisplay([itInno, laInno, compietaAlt], false);
  assert(filtered.length === 2, "senza latino: italiano + Oppure compieta");
  assert(
    hymnWordConsonantEndRatio(laInno.stanzas.flat().join(" ")) >
      hymnWordConsonantEndRatio(itInno.stanzas.flat().join(" ")),
    "latino: più parole che finiscono in consonante",
  );
}

console.log("OK test-ore-parsers");
