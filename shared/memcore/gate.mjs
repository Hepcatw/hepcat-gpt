// Only message structure belongs here. The models decide relevance.
export function stripProtocol(text) {
  return String(text ?? "").replace(/\[(?:图片|视频|语音|文件|表情|商城表情|合并转发)(?:[:：=][^\]]*)?\]|\[(?:CQ:|at:|reply:|image:|msg=)[^\]]*\]|@\d{5,15}\b/gi, " ");
}
