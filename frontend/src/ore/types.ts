export type OreHourId =
  | "invitatorio"
  | "ufficio"
  | "lodi"
  | "ora-media"
  | "vespri"
  | "compieta";

export type MediaId = "terza" | "sesta" | "nona";
export type InvitPsalmId = "94" | "99" | "66" | "23";

export type Hymn = { label: string | null; stanzas: string[][] };

/** Intestazioni letture Ufficio (fonte, rif., tema, edizione). */
export type ReadHeadRole = "source" | "ref" | "theme" | "edition";

export type OreBlock =
  | { k: "title"; text: string }
  | { k: "psalmHead"; num: string; name: string; sub: string; cite: string }
  | { k: "readHead"; role: ReadHeadRole; text: string }
  | { k: "sub"; text: string }
  | { k: "rubric"; lab: string; text: string }
  | { k: "omit"; text: string; /** Rubrica rossa CEI (es. niente Gloria dopo Benedicite). */ ceiRubric?: boolean }
  | { k: "stanza"; lines: string[]; hang?: number[]; /** Magnificat/Benedictus in bundle. */ gospelCanticle?: true }
  | { k: "hymn"; hymns: Hymn[] }
  | { k: "prose"; text: string }
  | { k: "tone"; intro: string; refrain: string }
  | { k: "marian"; antiphons: string[][] };

export type ParsedHour = {
  hour: OreHourId | MediaId;
  blocks: OreBlock[];
  error?: string;
  /**
   * `ldo`: ora riempita da liturgiadelleore.it perché il CEI non c’era.
   * In una memoria quel testo usa il comune (salmi da festa). Si ritenta il CEI
   * senza buttare l’ora già in cache se il nuovo fetch non ha contenuto.
   */
  origin?: "cei" | "ldo";
};

export type DayHoursMeta = {
  dateLabel: string;
  seasonLine: string;
  psalterLine: string;
  colorHex: string;
  /** Banner grezzo CEI (per non ricomporlo da seasonLine + psalterLine). */
  ceiBanner?: string;
};

export type DayHoursCache = {
  date: string;
  invitAnt: string;
  /** True solo dopo un GET invitatorio andato a buon fine (HTML ricevuto). */
  invitFetched: boolean;
  meta: DayHoursMeta;
  hours: Partial<Record<OreHourId | MediaId, ParsedHour>>;
  fetchedAt: number;
  /**
   * Versione del *contenuto* (parse/blocchi), non del nome chiave AsyncStorage.
   * La chiave resta `ore_day_<data>`; si alza solo questo campo se serve una migrazione.
   */
  schemaVersion?: number;
};
