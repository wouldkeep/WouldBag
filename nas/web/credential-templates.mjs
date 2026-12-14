// Each template names the values to encrypt together. Optional fields end in '?'.
export const credentialGroups = {
  github: {title:'GitHub', templates:{
    '细粒度个人访问令牌（fine-grained PAT）':['Token'],
    '经典个人访问令牌（classic PAT）':['Token'],
    'GitHub App':['App ID','PEM 私钥','Webhook Secret?'],
    'OAuth App':['Client ID','Client Secret'],
    'SSH / Deploy Key':['SSH 私钥','私钥口令?'],
    'Actions Secret / Webhook Secret':['密钥值'],
  }},
  api: {title:'通用 API 与开发服务', templates:{
    'API Key':['API Key'], 'Bearer Token':['Token'], 'OAuth 2.0':['Client ID','Client Secret','Refresh Token?'],
    'GitLab 访问令牌':['Token'], 'Webhook 签名':['签名密钥'],
  }},
  cloud: {title:'云服务与对象存储', templates:{
    'AWS / S3':['Access Key ID','Secret Access Key','Session Token?'],
    '阿里云 / 腾讯云':['密钥 ID','密钥 Secret'], 'Azure 应用':['Tenant ID','Client ID','Client Secret'],
    'Google 服务账号':['服务账号 JSON'], '百度网盘应用':['App Key','Secret Key','Refresh Token?'],
  }},
  ssh: {title:'服务器与证书', templates:{
    'SSH 私钥':['SSH 私钥','私钥口令?'], 'TLS 证书':['证书 PEM','PEM 私钥','证书链?'],
    '服务器账号':['用户名','密码','主机?'],
  }},
  signing: {title:'软件签名', templates:{
    'Windows 证书引用':['证书指纹','证书存储区'],
    'PFX 签名凭据':['PFX（Base64）','PFX 密码?','证书指纹?'],
  }},
  db: {title:'数据库与账号', templates:{
    '数据库连接串':['连接串'], '数据库账号':['用户名','密码','主机?','数据库名?'],
    '用户名和密码':['用户名','密码'],
  }},
  other: {title:'其他 / 自定义类型', templates:{
    '单个密钥':['密钥值'], '成对密钥':['标识','密钥值'], '多行文本':['多行内容'],
  }},
};
export const models = {
  openai:{title:'OpenAI 官方 API',presets:['gpt-4.1-mini','gpt-4.1']},
  deepseek:{title:'DeepSeek',presets:['deepseek-flash']},
  go:{title:'OpenCode Go',presets:['deepseek-v4.1-flash']},
  compatible:{title:'自定义兼容接口',presets:['gpt-4.1-mini','deepseek-flash']},
};
export const officialOpenAIEndpoint='https://api.openai.com/v1/chat/completions';
