// AI 비서실 프론트엔드 설정
//
// 여기에는 "공개 값"만 넣습니다. 절대 비밀값을 넣지 마세요.
//  - GOOGLE_CLIENT_ID : Google Cloud Console > OAuth 클라이언트 ID (웹 애플리케이션)
//  - RELAY_BASE_URL   : Render에 올린 ai-office-relay 주소 (끝에 / 없이)
//
// 이 두 값을 바꾸면 로그인이 켜집니다. 그대로 두면 로그인 화면에서
// "설정이 필요해요" 안내가 뜨고, ?demo=1 로 화면만 미리 볼 수 있습니다.
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "582050177940-1te1i1mmsdgj1pqsp0do7p39qp0mneqd.apps.googleusercontent.com",
  RELAY_BASE_URL: "https://ai-office-relay-t99w.onrender.com",
  APP_TITLE: "AI 비서실",
};
