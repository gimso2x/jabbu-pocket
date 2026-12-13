// 루틴 검증기(owner.md·교정 장부)가 "비밀 모양이 남았는가"만 볼 때 쓰는 얇은 판정기.
// 모양 정규식은 `src/redact.ts`의 `secretShapes` 하나만 쓰고, 마스킹은 그 파일의 `redact`를 쓴다(규칙 중복 금지).
import { redact, secretShapes } from "../redact";

const SECRET_SHAPE = new RegExp(secretShapes("+"), "g");

/** 글에 비밀 모양 토큰이 하나라도 있으면 true. `redact`처럼 홈 경로·개인정보는 보지 않는다. */
export function hasSecretShape(text: string): boolean {
	SECRET_SHAPE.lastIndex = 0;
	return SECRET_SHAPE.test(text);
}

/** 수집 발췌에 쓰는 마스킹: 비밀 모양·홈 경로·개인정보를 기존 `redact` 한 곳에서 지운다. */
export function maskRoutineText(text: string): string {
	return redact(text);
}
