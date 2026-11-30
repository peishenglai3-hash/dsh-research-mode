// W07 vocabulary: research objects that are related, data sources that are named, and
// publication components that are not publications.
//
// Why a separate file instead of extending lexicon.js
// ---------------------------------------------------
// lexicon.js carries a load-bearing claim in its own header: its lists are the project's
// stated vocabulary, and the W06 retained set was frozen against them. Rewriting that file
// makes it impossible to tell afterwards whether a scoring change moved a W06 case because
// the model got better or because the list was quietly grown around the failing sample. So
// the W07 additions live here, each with the reason it exists and the failure it answers.
// relevance.js imports both; the W06 lists are untouched.
//
// Three additions, each tied to a W06 failure that was recorded before this file existed:
//
//   1. OBJECT_FAMILIES — W06 §9.4 and g1a-before-after.md §6: the lexicon treated 城乡 and
//      乡村 as unrelated objects, so a paper about the rural half of an urban-rural question
//      scored object=0 and fell 15 places. That was not a weighting problem: an urban-rural
//      question genuinely *contains* the rural one. The relation is a partial fit, and a
//      partial fit is what the score should say.
//   2. DATASET_TERMS — W06 §9.3 case 2: the query named a survey (CEPS) and the ranking kept
//      two sports-education papers whose only overlap was 学生/调查/教育. A named data source
//      is one of the strongest discriminators a social-science query has, and it was not a
//      dimension at all.
//   3. COMPONENT_SIGNALS — W06 §9.3 case 3: three of the top three for a Bourdieu query were
//      "Decision letter for …" and "Review for …" records from Crossref. They are not papers
//      about Bourdieu; they are referee reports *on* one paper about Bourdieu. Publication
//      components get their own classification so they can be set aside — visibly, and with
//      an override — rather than scored as weak topical matches.
//
// None of this is a semantic model. Every entry is a string list or a pattern, every match is
// named in the evidence, and every classification can be overridden by the reader.

/**
 * Research objects that are nested rather than distinct.
 *
 * `relation` describes the *breadth* of the label:
 *   both     — covers the urban and the rural side (城乡, 城镇)
 *   urban    — the urban side only
 *   rural    — the rural side only
 *   county   — an administrative whole that contains both but is not the same contrast
 *
 * Partial credit is awarded when the candidate's object is *contained in* the query's object
 * (subset) or *contains* it (superset). Two disjoint sides score zero — that is the one case
 * where "different research object" is the correct verdict, and the case the W06 lexicon got
 * right by accident while getting the nested case wrong.
 */
export const OBJECT_FAMILIES = [
  {
    id: 'urban_rural',
    label: 'urban / rural',
    members: {
      城乡: 'both',
      城镇: 'both',
      城市: 'urban',
      乡村: 'rural',
      农村: 'rural',
      县域: 'county',
    },
    membersEn: {
      'urban-rural': 'both',
      'urban and rural': 'both',
      'rural-urban': 'both',
      urban: 'urban',
      rural: 'rural',
      village: 'rural',
      villages: 'rural',
      city: 'urban',
      cities: 'urban',
      county: 'county',
      counties: 'county',
    },
    /** Subset = the candidate studies one half of what the query asked about. */
    partialCredit: { subset: 0.6, superset: 0.7, disjoint: 0, countyToRural: 0.5, countyToUrban: 0.5 },
  },
  {
    id: 'school_stage',
    label: 'school stage',
    members: {
      小学: 'primary',
      初中: 'lower_secondary',
      高中: 'upper_secondary',
      中学: 'secondary',
      大学: 'tertiary',
      高校: 'tertiary',
      幼儿园: 'preschool',
    },
    membersEn: {
      primary: 'primary',
      elementary: 'primary',
      secondary: 'secondary',
      high: 'upper_secondary',
      college: 'tertiary',
      university: 'tertiary',
    },
    partialCredit: { subset: 0.6, superset: 0.7, disjoint: 0 },
  },
]

/**
 * A named data source. Social-science queries use these as discriminators far more often
 * than they use topical nouns: "CEPS 城乡 教育" is a question about one survey, and a paper
 * that did not use that survey cannot answer it however many of the words it shares.
 *
 * The alias lists exist because the same survey is written four ways in four databases.
 */
export const DATASET_TERMS = [
  { id: 'CEPS', zh: ['中国教育追踪调查', '教育追踪调查'], en: ['ceps', 'china education panel survey'] },
  { id: 'CFPS', zh: ['中国家庭追踪调查', '家庭追踪调查'], en: ['cfps', 'china family panel studies'] },
  { id: 'CGSS', zh: ['中国综合社会调查', '综合社会调查'], en: ['cgss', 'china general social survey'] },
  { id: 'CHIP', zh: ['中国家庭收入调查', '中国住户调查'], en: ['chip', 'china household income project'] },
  { id: 'CHARLS', zh: ['中国健康与养老追踪调查'], en: ['charls', 'china health and retirement longitudinal study'] },
  { id: 'CHNS', zh: ['中国健康与营养调查'], en: ['chns', 'china health and nutrition survey'] },
  { id: 'CLDS', zh: ['中国劳动力动态调查'], en: ['clds', 'china labor-force dynamics survey'] },
  { id: 'CDS', zh: ['中国家庭发展追踪调查'], en: ['cds'] },
  { id: 'PISA', zh: ['国际学生评估项目', 'PISA测试'], en: ['pisa', 'programme for international student assessment'] },
  { id: 'CNKI', zh: ['中国知网'], en: ['cnki'] },
  { id: 'CSS', zh: ['中国社会状况综合调查'], en: ['css', 'chinese social survey'] },
]

/**
 * Publication components. A Crossref record can describe the article, or it can describe one
 * artifact *around* the article: the decision letter, the referee report, the author response,
 * the editorial, the correction notice. Only the first is a publication of the subject.
 *
 * Matched on the record's title prefix and on the DOI suffix, because Crossref encodes the
 * component in both places (10.1162/qss_a_00232/v2/decision1). A pattern that fires without
 * either signal would be guessing, so the classifier reports which signal fired.
 */
export const COMPONENT_PATTERNS = [
  {
    component: 'peer_review_component',
    label: 'peer-review component (decision letter / referee report / author response)',
    title: [/^\s*decision letter for\s*["“']/i, /^\s*review for\s*["“']/i, /^\s*author response for\s*["“']/i, /^\s*referee report/i, /^\s*editor(?:'s)? decision/i, /审稿意见/, /评审意见/, /匿名评审意见/],
    doiSuffix: [/\/v\d+\/decision\d*$/i, /\/v\d+\/review\d*$/i, /\/v\d+\/recommendation\d*$/i, /\/v\d+\/author[-_]?response\d*$/i, /\/peer[-_]?review$/i],
  },
  {
    component: 'editorial_front_matter',
    label: 'editorial or front matter',
    title: [/^\s*editorial\s*[:：]/i, /^\s*editor's introduction/i, /^\s*editors?'? introduction/i, /^\s*from the editors?\b/i, /^\s*front matter/i, /^\s*编者按/, /^\s*卷首语/, /^\s*发刊词/],
    doiSuffix: [/\/editorial$/i, /\/front[-_]?matter$/i, /\/errata$/i, /\/corrigend/i],
  },
  {
    component: 'correction_notice',
    label: 'correction, erratum or retraction notice',
    title: [/^\s*correction to\b/i, /^\s*corrigendum\b/i, /^\s*erratum\b/i, /^\s*retraction\b/i, /^\s*retracted article/i, /^\s*expression of concern/i, /^\s*更正/, /^\s*勘误/, /^\s*撤稿/],
    doiSuffix: [/\/corrigend/i, /\/erratum$/i, /\/retraction$/i],
  },
]

/** Terms that only ever name a *kind of edition* — used by the edition/translation identity code. */
export const EDITION_TERMS = {
  edition: [/第\s*([一二三四五六七八九十百零\d]+)\s*版/, /修订版/, /增订版/, /(?:(\d+)(?:st|nd|rd|th)\s+edition)/i, /revised edition/i],
  translation: [/中译本/, /译本/, /译著/, /translated by/i, /trans\.[\s:]/i],
  original: [/原典/, /原著/, /原文/, /手稿/, /全集/, /选集/, /collected works/i, /manuscript/i],
  chapter: [/第\s*([一二三四五六七八九十百零\d]+)\s*[章节篇卷]/, /chapter\s+(\d+)/i],
}

/** Words a query uses to say "I mean the classic / the source text, not a commentary on it". */
export const ORIGINAL_WORK_TERMS = ['原典', '原著', '原文', '手稿', '经典', '全集', '选集', '中译本', '译本', '译著', '第一版', '修订版']
export const ORIGINAL_WORK_TERMS_EN = ['original', 'manuscript', 'collected works', 'translation', 'edition', 'classic']
