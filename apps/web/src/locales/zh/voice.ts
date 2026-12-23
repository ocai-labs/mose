// Voice: Try it on Settings → AI services, dictation in the message field, and the call card.
export const voice: Record<string, string> = {
  // Settings → AI services → Speech input
  'Speech input': '语音输入',
  'Try it': '试一下',
  'Listening… {time} / {limit}': '正在听… {time} / {limit}',
  'Transcribing…': '正在识别…',
  '(nothing heard)': '（什么也没听到）',
  '{audio} s of audio; the final text came {wait} s after you stopped.': '录音 {audio} 秒；停止后 {wait} 秒出了定稿。',

  // The composer's microphone
  'Dictate a message': '听写消息',
  'Dictation needs a speech input model in Settings → AI services':
    '听写需要先在 设置 → AI 服务 里为语音输入选一个模型',
  'Listening for dictation': '正在听写',
  'Finishing dictation': '正在完成听写',
  'Starting dictation': '正在开始听写',
  'Starting…': '正在开始…',
  'Cancel recording': '取消录音',
  'Stop recording': '停止录音',
  'Microphone unavailable: {reason}': '麦克风不可用：{reason}',
  "Couldn't transcribe: {reason}": '无法识别：{reason}',
  'The microphone needs a secure address. Open Mose at http://localhost on this computer, or over HTTPS on other devices.':
    '麦克风需要安全地址。在这台电脑上用 http://localhost 打开 Mose，在其他设备上用 HTTPS 打开。',
  'This browser cannot record audio.': '这个浏览器不能录音。',
  'Microphone access was blocked. Allow it for this site in the browser settings, then try again.':
    '麦克风权限被拦截了。请在浏览器设置里允许这个网站使用麦克风，然后再试一次。',
  'No microphone was found.': '没有找到麦克风。',
  'The microphone is in use by another app.': '麦克风正被其他应用占用。',
  'Could not start the microphone.': '无法打开麦克风。',

  // Why an utterance failed
  'Dictation needs a speech input model. Pick one in Settings → AI services.':
    '听写需要语音输入模型。请在 设置 → AI 服务 里选一个。',
  'The speech-to-text service needs an API key. Add one in Settings → AI services.':
    '语音识别服务需要 API key。请在 设置 → AI 服务 里添加。',
  'The speech-to-text service did not accept the API key. Check or replace it in Settings → AI services.':
    '语音识别服务不接受这个 API key。请在 设置 → AI 服务 里检查或更换。',
  'The speech-to-text service does not offer this model. Pick another in Settings → AI services.':
    '语音识别服务没有这个模型。请在 设置 → AI 服务 里另选一个。',
  'This API key is not allowed to transcribe audio. Check its permissions.':
    '这个 API key 没有语音识别的权限。请检查它的权限。',
  'The speech-to-text account has no credit left. Check its billing, then try again.':
    '语音识别账户的余额用完了。请检查账单，然后再试一次。',
  'The speech-to-text service is limiting requests right now. Try again in a moment.':
    '语音识别服务现在在限制请求。请稍后再试。',
  'Transcription took too long. Try again.': '识别用时太长。请再试一次。',
  'Could not reach the speech-to-text service. Check that it is running, then try again.':
    '连不上语音识别服务。请确认它在运行，然后再试一次。',
  'This recording is too long. Record a shorter one.': '这段录音太长了。请录短一点。',
  'The speech-to-text service could not read this recording. Try recording again.':
    '语音识别服务读不了这段录音。请重新录一次。',
  'No speech was heard in this recording.': '这段录音里没有听到说话。',
  'The speech-to-text service could not transcribe this recording right now. Try again.':
    '语音识别服务现在无法识别这段录音。请再试一次。',
  'Mose did not accept this recording. Reload the page, then try again.':
    'Mose 没有接受这段录音。请刷新页面，然后再试一次。',
  'Another recording is still being transcribed. Try again in a moment.': '还有一段录音在识别中。请稍后再试。',
  'Lost the connection to Mose. Try again.': '和 Mose 的连接断了。请再试一次。',
  // The call card (a preview until calls are built)
  Call: '通话',
  'Call (coming soon)': '通话（即将推出）',
  'Calls are coming soon': '通话功能即将推出',
  'Call status': '通话状态',
  'Mute call audio': '关闭通话声音',
  'Unmute call audio': '打开通话声音',
  Mute: '静音',
  Unmute: '取消静音',
  'End call': '挂断',
  'Move call controls': '移动通话窗口',
  'Resize call controls': '调整通话窗口大小',
};
