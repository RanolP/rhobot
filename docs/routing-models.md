# 라우트 판단 모델 후보 (2026-11-27 조회)

spec.md "오케스트레이터"의 판단 모델 후보를 공식 문서로 확인한 결과다. 선호 조건은 ZDR(Zero Data Retention) 또는 로컬 실행이다.

## 후보

- **OpenAI decision / OpenAI luna:** 같은 제품이다. OpenAI Decisions API(`POST /v1/decisions`)이고 지원 모델은 `gpt-6-luna` 하나다. "Currently, only `gpt-6-luna` is supported." (https://developers.openai.com/api/docs/guides/decisions)
  - ZDR: 조건부다. OpenAI 사전 승인이 필요하다. "Currently, these controls are subject to prior approval by OpenAI and acceptance of additional requirements." 기본값은 남용 모니터링 로그 30일 보관이다. (https://developers.openai.com/api/docs/guides/your-data)
  - 로컬: 불가다. API와 Azure 호스팅만 있다.
- **Gemini decision:** Gemini Decisions API, 모델 `gemini-decision-1`이다. 2026-11-11 발표됐다. (https://aistudio.google.com/docs/models/gemini-decision-1)
  - ZDR: 불명이다. Gemini API는 ZDR을 보장하지 않는다. "If your workload requires guaranteed zero data retention or enterprise data processing agreements, use Vertex AI." (https://ai.google.dev/gemini-api/docs/zdr) Decision 1은 Vertex에서 아직 쓸 수 없다. (2차 출처: innfactory.ai)
  - 로컬: 불가다. (2차 출처)
- **jev:** TypeSafe의 `jev-1.14.0`, `POST /v1/systemone`이다. (https://docs.typesafe.ai/models)
  - ZDR: 조건부다. 엔터프라이즈 고객이 신청한다. "We also offer zero data retention (ZDR) for enterprise customers. To learn more, fill out the support request form." (https://docs.typesafe.ai/legal)
  - 로컬: 불명이다. 공식 문서에 자체 호스팅 언급이 없다.
- **Gemini Hydrogen:** `gemini-4-hydrogen`이다. decision 전용이 아닌 범용 에이전트 모델이다. (https://deepmind.google/models/model-cards/gemini-4-hydrogen/)
  - ZDR: 조건부다. Vertex(Gemini Enterprise Agent Platform) 경로에서 `store = false` 등을 직접 설정해야 한다. (https://docs.cloud.google.com/gemini-enterprise-agent-platform/resources/zero-data-retention)
  - 로컬: 불가다.

## 로컬에서 돌릴 수 있는 jev 같은 모델

- **Cloudflare Clef-Flash:** 9B, Apache-2.0이다. Qwen3.5-9B 기반이다. 모델 카드: "The Clef API is fully compatible with Jev and SystemOne." (https://huggingface.co/Cloudflare/clef-flash)
- **Cloudflare Clef:** 27B, Apache-2.0이다. 테스트 환경은 H200 1장이다. (https://huggingface.co/Cloudflare/clef)
- **Laya:** 421M, Apache-2.0이다. ModernBERT-large 기반이다. "It accepts every question shape the Jev API does". Clef 모델 카드의 비교표에서는 점수가 낮다. (https://huggingface.co/convaiinnovations/laya)

## 확인하지 못한 것

- jev 가중치 비공개 여부(공식 문구 없음)
- `gpt-6-luna`와 `gemini-decision-1`이 모델 단위 ZDR 제외 대상인지
- 벤치마크 수치는 Cloudflare 자체 측정이다.
