/**
 * 순수 절차 중계 판정: 문장 전체가 조회·점검의 의도나 진행을 알릴 뿐 아무 내용(발견·결과·질문·경고·평가)도 담지
 * 않는 중간 발화인지. 보수적 판정이 원칙이라 하나라도 걸리면 false(그대로 통과)다. `interimOf`의 `wait`·`ask`
 * 메모 억제에만 쓴다(`answers.ts`); stop 최종 답변은 이 판정을 거치지 않는다.
 */

/** 문장 경계: 줄바꿈과 `!`·`?`·`…`·`—`·`:`, 그리고 공백이나 문장 끝 앞의 `.`(`server.ts` 같은 파일명은 쪼개지 않는다). */
const SENTENCE_BOUNDARY = /[\n!?…—:]+|(?<=\.)\s+/;

/** 조회·점검 동사 어간(한국어). */
const KO_STEMS = ["보", "볼", "봐", "본", "확인", "조회", "검색", "읽", "살펴", "점검", "찾아", "뒤져", "훑어", "파악"];
/** 의도·진행 어미(한국어). 어간 바로 뒤(하·해·조사 등 2글자 이내)에 와야 같은 동사의 어미로 본다. */
const KO_ENDINGS = ["게요", "게용", "겠습니다", "겠어요", "겠네요", "려고요", "려구요", "중이", "중입니다", "부터요"];
/** 어간+어미 결합(2글자 이내 브리지)과 `고 있` 진행형, `볼까` 의문형(물음표 없는 경우만 위에서 걸러진다). */
const KO_PROCEDURAL = new RegExp(
	`(?:${KO_STEMS.join("|")})(?:[가-힣 ]{0,2}(?:${KO_ENDINGS.join("|")})|[가-힣]{0,2}고\\s?있)|볼까`,
);
/** 발견·과거 신호(한국어): 같은 문장에 있으면 절차 어미가 있어도 발견과 섞인 것으로 본다. */
const KO_DISCOVERY = /더니|는데|있었|없었|봤|확인했|조회했|검색했|찾았|읽었|살폈|점검했|파악했|뒤졌|훑었/;

/**
 * 발견·실패·평가 신호: 한 문장에 하나라도 있으면 절차 어미나 의도 표지가 함께 있어도 내용이 섞인 메모라 그대로 통과시킨다.
 * `있습니다`는 단독 신호가 아니다("확인하고 있습니다"는 절차 문장): 수량이나 발견 명사와 함께일 때만 신호다.
 */
const FINDING_SIGNAL = new RegExp(
	[
		"실패|오류|에러|없습니다|없어요|깨졌|빠졌|누락",
		"\\d+\\s?(?:건|개|곳|줄|명|번|군데)(?:이|가)?\\s?있",
		"(?:오류|에러|버그|문제|차이|변경|경고)(?:가|이)\\s?(?:\\S+\\s)?있",
		"\\b(?:fails|failed|throws|threw|dropped|drops|broke|broken|crash(?:es|ed)?|missing|found|bugs?|errors?)\\b",
		"\\b\\d+\\s+(?:files?|errors?|lines?|tests?|failures?)\\b",
	].join("|"),
	"i",
);

/** 의도 표지(영어). */
const EN_INTENT = /\b(?:let me|let's|i'll|i will|we'll|we will|i'm|we're|going to|next|first|then|now)\b/i;
/** 조회 동사(영어). 과거형(checked 등)은 이 정규식에 걸리지 않는다. */
const EN_VERBS =
	/\b(?:check|look|read|inspect|review|scan|search|query|grep|open|examine|verify)\b|\bdig into\b|\bpull up\b/i;
/** 진행형 조회 동사(영어). */
const EN_PROGRESSIVE =
	/\b(?:checking|looking|reading|inspecting|reviewing|scanning|searching|querying|grepping|opening|examining|verifying|pulling|digging)\b/i;
/** 평가 구문(영어): looking good 같은 결과 평가는 조회 동사가 아니다. */
const EN_EVALUATION =
	/\b(?:look|looks|looking)\s+(?:good|fine|clean|great|solid|wrong|bad|off|ok|okay|broken|failed|busy)\b/i;
/** 문장이 진행형 조회 동사로 시작하면 의도 표지가 없어도 진행 중계다("Checking the failing lane."). */
const EN_PROGRESSIVE_LEAD =
	/^\s*(?:i'm|we're|now\s+)?(?:checking|looking|reading|inspecting|reviewing|scanning|searching|querying|grepping|opening|examining|verifying|pulling up|pulling|digging into|digging)\b/i;

/** 한 문장이 순수 절차 중계인지: 한국어(어간+어미 결합, 발견 신호 없음)나 영어(의도 표지+조회 동사, 평가 구문 제외) 중 하나. */
const isProceduralSentence = (sentence: string): boolean => {
	if (FINDING_SIGNAL.test(sentence)) return false;
	if (KO_PROCEDURAL.test(sentence) && !KO_DISCOVERY.test(sentence)) return true;
	if (!EN_INTENT.test(sentence) && !EN_PROGRESSIVE_LEAD.test(sentence)) return false;
	const body = sentence.replace(EN_EVALUATION, " ");
	return EN_VERBS.test(body) || EN_PROGRESSIVE.test(body);
};

/**
 * Whether `text` is a pure procedural interim relay: every sentence only announces looking or checking (no question
 * `?`, no finding, warning, evaluation, or mixed message — those all pass through unchanged). An empty or
 * whitespace-only text is procedural.
 */
export function isProceduralInterim(text: string): boolean {
	if (text.trim() === "") return true;
	if (text.includes("?")) return false;
	const sentences = text
		.split(SENTENCE_BOUNDARY)
		.map((sentence) => sentence.trim())
		.filter((sentence) => sentence !== "");
	return sentences.every(isProceduralSentence);
}
