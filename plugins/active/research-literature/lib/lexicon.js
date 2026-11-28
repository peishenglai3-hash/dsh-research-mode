// Term lists used by relevance.js. Not a judgement engine, and not a model.
//
// These are plain word lists. They exist for one reason: Chinese has no word separators, so
// "which part of the query names the object being studied" cannot be answered by splitting
// on spaces. Without a list, the only option left is character n-grams, which happily match
// 乡 in 城乡 against 乡 in 乡村 and call two different research objects the same.
//
// Three honest caveats, because a reader will otherwise over-trust the scores:
//
//   1. A miss is not irrelevance. If a query uses a phrase no list here knows, relevance
//      falls back to n-gram coverage and the dimension is reported as such. The fallback is
//      weaker, not wrong.
//   2. Adding a term changes scoring. That is why the retained evaluation set in
//      `_audit/w06/lit/retained-set.json` was frozen (and committed) before the lexicon was
//      extended for any reason other than the project's own stated vocabulary. The lists
//      below are the project's vocabulary (digital inequality, education, evaluation,
//      social theory) plus ordinary Chinese social-science method terms — not terms lifted
//      from test queries.
//   3. The bridge is deliberately small. It covers ~90 concept pairs; everything else is
//      reported as cross-script incomparable rather than scored zero. A candidate whose
//      script cannot be compared must never be sorted as if it were irrelevant.

/** Terms naming *who/what* is studied: places, populations, organisations. */
export const OBJECT_TERMS = [
  '中国', '美国', '英国', '日本', '欧洲', '西方', '全球', '东亚', '北美', '发展中国家',
  '城乡', '城市', '乡村', '农村', '城镇', '县域', '村庄', '社区', '街道', '乡镇',
  '青少年', '儿童', '幼儿', '学生', '小学生', '中学生', '大学生', '研究生', '博士生', '硕士生',
  '毕业生', '教师', '家长', '父母', '家庭', '子女', '独生子女', '留守儿童', '流动儿童',
  '老人', '老年人', '中老年', '青年', '女性', '男性', '母亲', '父亲',
  '农民工', '农民', '农户', '劳动力', '务工人员', '居民', '公民', '网民', '用户',
  '少数民族', '残疾人', '移民', '流动人口', '人口',
  '学校', '大学', '高校', '中学', '小学', '幼儿园', '课堂', '班级', '导师', '导学',
  '政府', '企业', '组织', '机构', '平台', '社区组织', '家庭结构', '阶层', '群体', '个体',
]

export const OBJECT_TERMS_EN = [
  'china', 'chinese', 'urban', 'rural', 'urban-rural', 'city', 'cities', 'village', 'villages', 'county', 'counties',
  'students', 'student', 'pupils', 'teachers', 'teacher', 'youth', 'adolescents', 'adolescent', 'children', 'parents',
  'families', 'family', 'household', 'households', 'women', 'men', 'workers', 'migrants', 'elderly', 'graduates',
  'schools', 'school', 'universities', 'university', 'citizens', 'residents', 'users', 'population', 'firms', 'organizations',
]

/** Terms naming a research method or design. */
export const METHOD_TERMS = [
  '实证', '经验研究', '定量', '定性', '纵向', '跨期', '面板', '追踪', '调查', '问卷',
  '访谈', '民族志', '田野', '参与观察', '实验', '准实验', '自然实验', '个案', '案例',
  '混合方法', '元分析', '综述', '文献综述', '理论', '思想史', '概念史', '学说史',
  '文本分析', '话语分析', '内容分析', '社会网络', '计算社会学', '机器学习',
  '双重差分', '工具变量', '断点回归', '结构方程', '回归', '比较研究', '历史社会学',
]

export const METHOD_TERMS_EN = [
  'empirical', 'quantitative', 'qualitative', 'longitudinal', 'panel', 'survey', 'interview', 'interviews',
  'ethnography', 'ethnographic', 'fieldwork', 'experiment', 'experimental', 'quasi-experiment',
  'case-study', 'case', 'mixed-methods', 'meta-analysis', 'review', 'theoretical', 'conceptual',
  'historical', 'textual', 'discourse', 'content-analysis', 'computational', 'machine-learning',
  'difference-in-differences', 'instrumental-variable', 'regression-discontinuity', 'structural-equation',
]

/** Terms naming a *kind of publication* — including "the original/classic edition". */
export const SOURCE_TYPE_TERMS = [
  '期刊论文', '论文', '学位论文', '博士论文', '硕士论文', '专著', '著作', '译著', '译文',
  '报告', '研究报告', '蓝皮书', '白皮书', '工作论文', '预印本', '会议论文', '综述文章',
  '年鉴', '手册', '教科书', '教材', '原典', '经典', '原文', '原著', '中译本', '全集',
]

export const SOURCE_TYPE_TERMS_EN = [
  'journal-article', 'article', 'dissertation', 'thesis', 'book', 'monograph', 'report', 'working-paper',
  'preprint', 'conference', 'review', 'handbook', 'textbook', 'translation', 'collected-works', 'original',
]

/**
 * Cross-script bridge: a Chinese query term and its usual English rendering.
 *
 * Only used to make a Chinese query and an English title *comparable at all*. A bridged
 * match counts for less than a literal same-script match (see relevance.js
 * BRIDGE_DISCOUNT), and every fired entry is named in the evidence, so a reader can see
 * exactly which translation did the work.
 */
export const BRIDGE = {
  数字鸿沟: ['digital divide'],
  数字: ['digital'],
  鸿沟: ['divide', 'gap'],
  差距: ['gap', 'inequality'],
  城乡: ['urban-rural', 'urban and rural', 'rural-urban'],
  乡村: ['rural', 'village'],
  农村: ['rural'],
  城市: ['urban', 'city'],
  中国: ['china', 'chinese'],
  教育: ['education', 'educational'],
  教育学: ['pedagogy', 'education'],
  均衡: ['equity', 'equality', 'balanced', 'equalization'],
  不平衡: ['inequality', 'imbalance', 'unequal'],
  公平: ['equity', 'fairness', 'justice'],
  学生: ['student', 'students', 'pupil', 'pupils'],
  教师: ['teacher', 'teachers'],
  青少年: ['youth', 'adolescent', 'adolescents'],
  儿童: ['children', 'child'],
  家庭: ['family', 'families', 'household'],
  家长: ['parents'],
  老人: ['elderly', 'older adults'],
  老年人: ['elderly', 'older adults'],
  女性: ['women', 'female', 'gender'],
  性别: ['gender'],
  农民工: ['migrant workers', 'migrant worker'],
  劳动力: ['labor', 'labour', 'workforce'],
  就业: ['employment'],
  收入: ['income'],
  贫困: ['poverty'],
  不平等: ['inequality'],
  素养: ['literacy', 'competence', 'competency'],
  数字素养: ['digital literacy'],
  媒介: ['media'],
  使用: ['use', 'usage'],
  互联网: ['internet'],
  手机: ['mobile phone', 'smartphone'],
  平台: ['platform', 'platforms'],
  算法: ['algorithm', 'algorithmic'],
  人工智能: ['artificial intelligence', 'ai'],
  技术: ['technology', 'technological'],
  信息技术: ['information technology', 'ict'],
  信息化: ['informatization', 'digitalization'],
  数字经济: ['digital economy'],
  数字化转型: ['digital transformation'],
  乡村振兴: ['rural revitalization', 'rural revitalisation', 'rural revitalization'],
  现代化: ['modernization', 'modernisation'],
  社会: ['social', 'society'],
  社会学: ['sociology', 'sociological'],
  理论: ['theory', 'theoretical'],
  场域: ['field'],
  惯习: ['habitus'],
  资本: ['capital'],
  实践: ['practice', 'practices'],
  结构: ['structure', 'structural'],
  制度: ['institution', 'institutional', 'institutions'],
  政策: ['policy'],
  评价: ['evaluation', 'assessment', 'evaluative'],
  承认: ['recognition', 'recognizability'],
  承认性: ['recognizability', 'recognisability'],
  绩效: ['performance'],
  考核: ['assessment', 'appraisal', 'evaluation'],
  治理: ['governance', 'govern'],
  权力: ['power'],
  话语: ['discourse'],
  知识: ['knowledge'],
  道德: ['moral', 'morality'],
  情感: ['emotion', 'affect', 'emotional'],
  原子化: ['atomization', 'atomisation', 'individualization'],
  共同体: ['community', 'communities'],
  布迪厄: ['bourdieu'],
  福柯: ['foucault'],
  马克思: ['marx', 'marxist'],
  涂尔干: ['durkheim'],
  韦伯: ['weber'],
  波兰尼: ['polanyi'],
  博尔坦斯基: ['boltanski'],
  历史唯物主义: ['historical materialism'],
  辩证法: ['dialectics', 'dialectical'],
}

/**
 * Words that carry no topical signal. Dropped before coverage is computed, in both
 * languages, so a title cannot win by sharing "the" or "研究" with the query.
 */
export const STOPWORDS_EN = new Set([
  'a', 'an', 'the', 'of', 'in', 'on', 'for', 'and', 'or', 'to', 'with', 'from', 'by', 'at',
  'as', 'is', 'are', 'be', 'been', 'its', 'it', 'this', 'that', 'these', 'those', 'into',
  'about', 'between', 'among', 'under', 'over', 'through', 'during', 'not', 'no', 'how',
  'what', 'why', 'when', 'which', 'who', 'whom', 'toward', 'towards', 'via', 'per', 'vs',
])

/**
 * Chinese filler that appears in titles but names nothing. Matched as whole segments only —
 * "研究" is dropped from "…的影响研究" but "研究生" (a population) is not, because the
 * object lexicon claims it first.
 */
export const STOPWORDS_CJK = [
  '的', '了', '与', '和', '及', '及其', '对', '在', '中', '之', '为', '以', '被', '把',
  '一个', '一种', '我们', '他们', '如何', '什么', '为什么', '怎样',
  '研究', '分析', '探讨', '初探', '考察', '反思', '述评', '思考', '审视', '论', '析',
  '影响', '作用', '机制', '路径', '逻辑', '视角', '视域', '视野', '背景下', '语境下',
  '基于', '以上', '以下', '及其对', '问题', '现象', '意义', '启示',
]
