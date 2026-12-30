// All filtering happens before the speaker client calls DSH. The host repeats
// the privacy check because local callers may also use the CLI.
const PRIVATE =
  /记住|记一下|请记|提醒|待办|备忘|日程|日历|闹钟|任务|忘记|我家|家里|家中|咱家|我的|卧室|次卧|主卧|厨房|客厅|餐厅|阳台|门锁|门铃|监控|摄像|密码|口令|验证码|身份证|银行卡|手机号码?|电话号码|地址|住址|通讯录|账号|帐号|账户|密钥|私钥|令牌|定位|homeassistant|api[_-]?key|(?:access|refresh)[_-]?token|sk-[\da-z_-]{6}|password|passcode|bearer|secret|https?:|www\.|@|\d{6}|[零〇一二三四五六七八九幺]{6}|(?:\d{1,3}\.){3}\d{1,3}/i
const DEVICE =
  /小爱同学|小爱小爱|打开|关闭|关掉|开启|启动|调高|调低|调到|设置|设定|开灯|关灯|开门|锁门|解锁|扫地|音量|播放|暂停|停止|下一首|发短信|打电话|执行|运行命令|下单|支付|转账|购物|今天天气|明天天气|天气预报|现在几点|现在多少度/
const KNOWLEDGE =
  /为什么|为何|什么是|是什么|怎么形成|如何形成|怎么回事|有多[大高远长深]|有多少[颗种个]|有什么区别|原理是什么|解释一下|科普一下|谁发明|谁发现/
const PREFIX = /^(?:问管家|请问管家|家庭管家)[\s，,。:：、！!]*/u
const clean = (text) => text.normalize('NFKC').replace(/[\p{Cf}\p{Z}\s]/gu, '')
const INVALID = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u

export function safeQuestion(input) {
  if (typeof input !== 'string' || input.length > 240 || INVALID.test(input)) return false
  const text = clean(input)
  return (
    text.length >= 2 &&
    !PRIVATE.test(text) &&
    !DEVICE.test(text) &&
    !/[<>]/.test(text) &&
    !PRIVATE.test(text.replace(/[\-()，,。]/g, ''))
  )
}

export function classify(input, supplement = false) {
  if (typeof input !== 'string' || input.length > 270 || INVALID.test(input)) return null
  const spoken = input.trim()
  const explicit = PREFIX.test(spoken)
  const question = spoken.replace(PREFIX, '').trim()
  if (!safeQuestion(question) || (!explicit && (!supplement || !KNOWLEDGE.test(clean(question))))) {
    return null
  }
  return { question, explicit }
}

export function safeAnswer(input) {
  if (typeof input !== 'string' || !input.trim() || input.length > 160) return false
  const text = clean(input)
  return (
    !INVALID.test(input.trim()) &&
    !PRIVATE.test(text) &&
    !/[<>{}\x60]|!\[|\]\(|小爱同学|小爱小爱|^问管家|^家庭管家|^请问管家|(?:^|[，。!！])打开|^停止/.test(
      text
    )
  )
}

const FAIL =
  /不知道|不清楚|不太懂|没听[懂清]|没理解|听不懂|不明白|不太明白|没[有]?找到|未找到|无法|不支持|查不到|没办法|获取失败|还不会|回答不了|不确定|没有相关|不具备|未连接|网络异常|出错了|失败了|再说[一遍次]|换个问法|换个问题|请稍[等候]|稍后再|正在(?:查|想|为你)|对不起|抱歉|不好意思|正在思考/
const FIELDS = [
  'text',
  'answer',
  'content',
  'tts',
  'speech',
  'speak',
  'result',
  'displayText',
  'description',
  'payload',
  'voice',
  'value',
  'queryResult',
]

function* fragments(value, depth = 0) {
  if (typeof value === 'string') yield value.slice(0, 700)
  else if (depth < 3 && value && typeof value === 'object') {
    const children = Array.isArray(value) ? value.slice(0, 4) : FIELDS.map((key) => value[key])
    for (const child of children) yield* fragments(child, depth + 1)
  }
}

// Inspect this turn's TTS/LLM fields only. Native text is never added to the
// model prompt. A native answer may arrive late, so check again before TTS.
export function answered(answers, question) {
  if (!Array.isArray(answers)) return false
  const plain = (value) => clean(value).replace(/[^\p{L}\p{N}]/gu, '')
  const echo = plain(question)
  for (const item of answers.slice(0, 4)) {
    if (
      !item ||
      typeof item !== 'object' ||
      (item.type != null && (typeof item.type !== 'string' || !/^(TTS|LLM)$/i.test(item.type)))
    )
      continue
    for (const part of [item.tts, item.llm]) {
      for (const phrase of fragments(part)) {
        const text = clean(phrase)
        if (!text || FAIL.test(text) || /请问|帮你问|再问|为你转|你好我是|小爱同学|\?$/.test(text))
          continue
        const extra = plain(text).replace(echo, '')
        if (extra.length >= 2 && !/^(?:好的|嗯嗯|等一下|请稍候|没听懂|好问题|稍等一下)$/.test(extra))
          return true
        if (/^\d$/.test(extra)) return true
      }
    }
  }
  return false
}
