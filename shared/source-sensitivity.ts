// Advisory labels, never a substitute for explicit access rules.
export function sensitiveName(name: string) {
    return /password|passwd|pwd|secret|token|credential|api[_-]?key|private[_-]?key|hash|salt|e[_-]?mail|phone|mobile|address|passport|id[_-]?card|identity|real[_-]?name|bank[_-]?card|密码|密钥|口令|邮箱|电话|手机|地址|证件|身份证|银行卡|姓名/i.test(name)
}

export function categoricalName(name: string) {
    return /(?:status|type|state|kind|level|plan|category|tier|role|currency|cycle|mode|channel|状态|类型|分类|等级|渠道|币种)$/i.test(name)
}
