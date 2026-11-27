import {
    UserModel, SettingModel, DomainModel, TokenModel, BlackListModel, Handler, UserNotFoundError, UserAlreadyExistError, ValidationError, MessageNotFoundError, PrivilegeError, param, PERM, PRIV, Types, query, MessageModel, SystemModel, requireSudo, yaml, BlacklistedError, db
} from 'hydrooj';

// ===== 在线 IP 归属地 =====
// 归属地一律走线上接口：插件不再打包 GeoLite2 库、不再 import maxmind。
// 原先「自带 62MB mmdb + 顶层 import maxmind」是换服务器后装不上的主因——
// maxmind 既没写进 package.json、也不是 hydrooj 的依赖，本机只是残留了孤儿包。
// 可在「系统设置」里改：login-guard.onlineProvider / login-guard.onlineKey / login-guard.notifyUids
const GEOIP_CACHE_TTL = 24 * 3600 * 1000; // 同一 IP 24 小时内不重复请求
const GEOIP_CACHE_MAX = 5000;
const geoCache = new Map<string, { at: number; val: any }>();

function cfgStr(key: string, def: string) {
    let v: any;
    try {
        v = (SystemModel as any).get(key);
    } catch (e) {
        v = undefined;
    }
    return v === undefined || v === null || v === '' ? def : String(v);
}

/** 省份/城市名归一化：去掉「省 / 市 / 自治区 / 特别行政区」等后缀，避免本地库与在线接口写法不一致导致误判 */
function normArea(s: any) {
    return String(s === undefined || s === null ? '' : s).replace(/[省市自治区特别行政区]/g, '').trim();
}

function mkRegion(country: any, city: any, display: string, source: string) {
    const key = [normArea(country), normArea(city)].filter(Boolean).join(' ');
    if (!key) return null;
    return { key, display: display || key, source };
}

/** 带超时的 JSON 请求；接口返回 JSONP / 多余包裹时也能容错 */
async function fetchJson(url: string, timeoutMs = 1500): Promise<any> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
        const res: any = await (fetch as any)(url, {
            signal: ac.signal,
            headers: { 'User-Agent': 'HydroOJ/login-guard', Accept: 'application/json,text/plain,*/*' },
        });
        if (!res.ok) return null;
        const text = await res.text();
        const m = String(text).match(/\{[\s\S]*\}/);
        return m ? JSON.parse(m[0]) : null;
    } catch (e) {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

/** 私有 / 回环 / 链路本地地址：在线接口对它们只会回「局域网IP」，拿来做异地比对必然误报，直接跳过 */
function isPrivateIp(ip: string) {
    const s = String(ip).trim().toLowerCase();
    if (s === '::1' || s === '::') return true;
    if (s.startsWith('fe80:') || s.startsWith('fc') || s.startsWith('fd')) return true;
    if (s.startsWith('127.') || s.startsWith('10.') || s.startsWith('192.168.') || s.startsWith('169.254.')) return true;
    const m = /^172\.(\d{1,3})\./.exec(s);
    if (m && +m[1] >= 16 && +m[1] <= 31) return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
    if (mapped) return isPrivateIp(mapped[1]);
    return false;
}

let qqKeyWarned = false;

async function onlineLookup(ip: string) {
    const provider = cfgStr('login-guard.onlineProvider', 'qq').trim().toLowerCase();
    if (!provider || provider === 'off' || provider === 'none') return null;
    const key = cfgStr('login-guard.onlineKey', '').trim();
    try {
        if (provider === 'qq' || provider === 'tencent') {
            if (!key) {
                if (!qqKeyWarned) {
                    qqKeyWarned = true;
                    console.log('[extension] 未配置腾讯位置服务 Key（login-guard.onlineKey），IP 归属地查询已跳过');
                }
                return null;
            }
            const d = await fetchJson(`https://apis.map.qq.com/ws/location/v1/ip?ip=${encodeURIComponent(ip)}&key=${encodeURIComponent(key)}`);
            if (!d || d.status !== 0) {
                if (d && d.message) console.log('[extension] 腾讯IP接口返回: %s', d.message);
                return null;
            }
            const a = (d.result && d.result.ad_info) || {};
            return mkRegion(a.nation, a.city, [a.nation, a.province, a.city].filter(Boolean).join(' '), 'qq');
        }
        if (provider === 'ipapi' || provider === 'ip-api') {
            const d = await fetchJson(`http://ip-api.com/json/${encodeURIComponent(ip)}?lang=zh-CN&fields=status,message,country,regionName,city`);
            if (!d || d.status !== 'success') return null;
            return mkRegion(d.country, d.city, [d.country, d.regionName, d.city].filter(Boolean).join(' '), 'ipapi');
        }
        if (provider === 'pconline') {
            const d = await fetchJson(`https://whois.pconline.com.cn/ipJson.jsp?ip=${encodeURIComponent(ip)}&json=true`);
            if (!d || d.err) return null;
            return mkRegion('中国', d.city, [d.pro, d.city].filter(Boolean).join(' '), 'pconline');
        }
    } catch (e) {
        console.log('[extension] 在线IP查询失败(%s): %s', provider, e.message);
    }
    return null;
}

/** 统一入口：只走线上接口；结果缓存 24 小时 */
async function resolveRegion(ip?: string) {
    if (!ip) return null;
    const k = String(ip).trim();
    if (isPrivateIp(k)) return null;
    const hit = geoCache.get(k);
    if (hit && Date.now() - hit.at < GEOIP_CACHE_TTL) return hit.val;
    let val = await onlineLookup(k);
    if (!val || !val.key) val = null;
    if (geoCache.size >= GEOIP_CACHE_MAX) geoCache.clear();
    geoCache.set(k, { at: Date.now(), val });
    return val;
}

function set(s: Setting, key: string, value: any) {
    if (!s) return undefined;
    if (s.family === 'setting_storage') return undefined;
    if (s.flag & SettingModel.FLAG_DISABLED) return undefined;
    if ((s.flag & SettingModel.FLAG_SECRET) && !value) return undefined;
    if (s.validation && !s.validation(value)) throw new ValidationError(key);
    if (s.type === 'boolean') {
        if (value === 'on') return true;
        return false;
    }
    if (s.type === 'number') {
        if (!Number.isSafeInteger(+value)) throw new ValidationError(key);
        return +value;
    }
    if (s.type === 'float') {
        if (Number.isNaN(+value)) throw new ValidationError(key);
        return +value;
    }
    if (value) {
        if (['json', 'yaml', 'markdown', 'textarea'].includes(s.type)) {
            if (!Types.Content[1](value)) throw new ValidationError(key);
        }
        if (s.type === 'text') {
            if (!Types.ShortString[1](value)) throw new ValidationError(key);
        }
    }
    if (s.subType === 'yaml') {
        try {
            yaml.load(value);
        } catch (e) {
            throw new ValidationError(key);
        }
    }
    if (s.subType === 'json') {
        try {
            JSON.parse(value);
        } catch (e) {
            throw new ValidationError(key);
        }
    }
    return value;
}

//用户管理
class ManageUsersHandler extends Handler {
    @query('page', Types.PositiveInt, true)
    @query('groupName', Types.string, true)
    @query('banStatus', Types.string, true)
    @query('loginTime', Types.string, true)
    async get(domainId: string, page = 1, groupName: string, banStatus: string, loginTime: string) {

        let filter = { _id: { $gte: 2 } };

        const groups = await UserModel.listGroup(domainId);
        if (groupName) {
            if (groupName === 'ungrouped') {
                const allGroupUids = groups.reduce((acc, group) => {
                    return acc.concat(group.uids);
                }, []);
                filter._id = { $nin: allGroupUids, $gte: 2 };
            } else {
                const groupInfo = groups.find(g => g.name === groupName);
                if (groupInfo) {
                    filter._id = { $in: groupInfo.uids };
                }
            }
        }

        // 添加封禁状态筛选逻辑
        if (banStatus === 'banned') {
            filter.priv = PRIV.PRIV_NONE;  // 封禁用户权限为0
        } else if (banStatus === 'active') {
            filter.priv = { $ne: PRIV.PRIV_NONE };  // 未封禁用户权限不为0
        }

        // 添加登录时间筛选逻辑
        if (loginTime) {
            const now = new Date();
            let timeThreshold: Date;
            switch (loginTime) {
                case 'recent_day':
                    timeThreshold = new Date(now.getTime() - 24 * 60 * 60 * 1000);
                    filter.loginat = { $gte: timeThreshold };
                    break;
                case 'recent_week':
                    timeThreshold = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
                    filter.loginat = { $gte: timeThreshold };
                    break;
                case 'recent_month':
                    timeThreshold = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
                    filter.loginat = { $gte: timeThreshold };
                    break;
                case 'recent_half_year':
                    timeThreshold = new Date(now.getTime() - 180 * 24 * 60 * 60 * 1000);
                    filter.loginat = { $gte: timeThreshold };
                    break;
                case 'not_login_day':
                    timeThreshold = new Date(now.getTime() - 24 * 60 * 60 * 1000);
                    filter.loginat = { $lt: timeThreshold };
                    break;
                case 'not_login_week':
                    timeThreshold = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
                    filter.loginat = { $lt: timeThreshold };
                    break;
                case 'not_login_month':
                    timeThreshold = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
                    filter.loginat = { $lt: timeThreshold };
                    break;
                case 'not_login_half_year':
                    timeThreshold = new Date(now.getTime() - 180 * 24 * 60 * 60 * 1000);
                    filter.loginat = { $lt: timeThreshold };
                    break;
            }
        }

        const [dudocs, upcount] = await this.paginate(
            UserModel.getMulti(filter).sort({ _id: -1 }),
            page,
            'ranking'
        );
        const udict = await UserModel.getList(domainId, dudocs.map((x) => x._id));
        const udocs = dudocs.map((x) => udict[x._id]);
        this.response.template = 'manage_users.html'; // 返回此页面
        this.response.body = { udocs, upcount, page, groupName, groups, banStatus, loginTime };
    }
}

//修改用户
class ManageUserEditHandler extends Handler {
    @requireSudo
    @param('uid', Types.Int)
    async get(domainId: string, uid: number) {
        const [current, sdoc, guard] = await Promise.all([
            UserModel.getById(domainId, uid),
            TokenModel.getMostRecentSessionByUid(uid, ['createAt', 'updateAt', 'updateIp', 'createIp']),
            db.collection(LOGIN_GUARD_COLL).findOne({ _id: uid }).catch(() => null),
        ]);
        if (!current) throw new UserNotFoundError(uid);

        if (sdoc) {
            sdoc.updateGeoip = (await resolveRegion(sdoc.updateIp || sdoc.createIp)) || {};
        }
        const settings = SettingModel.ACCOUNT_SETTINGS;
        this.response.template = 'manage_user_edit.html'; // 返回此页面
        this.response.body = { current, sdoc, settings, lastLogin: guard || null };
    }

    @requireSudo
    @param('uid', Types.Int)
    async postBan(domainId: string, uid: number) {
        await UserModel.ban(uid, 'Banned by '+ this.user.uname );
        this.response.body = { success: true };
    }

    @requireSudo
    @param('uid', Types.Int)
    async postUnban(domainId: string, uid: number) {
        await UserModel.setPriv(uid, SystemModel.get('default.priv'));
        this.response.body = { success: true };
    }

    @requireSudo
    @param('uid', Types.Int)
    async postLogout(domainId: string, uid: number) {
        await TokenModel.delByUid(uid);
        this.response.body = { success: true };
    }

    @requireSudo
    @param('uid', Types.Int)
    @param('phone', Types.String, true)
    @param('mail', Types.Email)
    async postSetInfo(domainId: string, uid: number, phone: string, mail: string) {
        if (mail) {
            const mailDomain = mail.split('@')[1];
            if (await BlackListModel.get(`mail::${mailDomain}`)) throw new BlacklistedError(mailDomain);

            const existingUser = await UserModel.getByEmail(domainId, mail);
            if (existingUser && existingUser._id !== uid) {
                throw new UserAlreadyExistError(mail);
            }
        }
        const current = await UserModel.getById(domainId, uid)

        if (mail !== current.mail) {
            await UserModel.setEmail(uid, mail);
        }

        phone = phone?.trim();
        if (phone) {
            await UserModel.setById(uid, { phone });
        }
        else {
            await UserModel.setById(uid, undefined, { phone: '' });
        }
        this.response.body = { success: true };
    }

    @requireSudo
    @param('uid', Types.Int)
    @param('displayName', Types.String, true)
    async postSetDisplayname(domainId: string, uid: number, displayName: string) {
        await DomainModel.setUserInDomain(domainId, uid, { displayName: displayName || '' });
        this.response.body = { success: true };
    }

    @requireSudo
    @param('uid', Types.Int)
    async post(args: any, uid: number) {
        const $set = {};
        const booleanKeys = args.booleanKeys || {};
        delete args.booleanKeys;
        const setter = (s) => UserModel.setById(uid, s);
        const settings = SettingModel.SETTINGS_BY_KEY;
        for (const key in args) {
            const val = set(settings[key], key, args[key]);
            if (val !== undefined) $set[key] = val;
        }
        for (const key in booleanKeys) if (!args[key]) $set[key] = false;
        if (Object.keys($set).length) await setter($set);
        if (args.viewLang && args.viewLang !== this.session.viewLang) this.session.viewLang = '';
        this.response.body = { success: true };
    }
}

//用户名修改
class ManageUnameChangeHandler extends Handler {
    @requireSudo
    @query('uidOrName', Types.UidOrName, true)
    async get(domainId: string, uidOrName: string) {
        this.response.template = 'manage_unamechange.html'; // 返回此页面
        this.response.body = { uidOrName };
    }

    @requireSudo
    @param('uidOrName', Types.UidOrName)
    @param('newUname', Types.Username)
    async post(domainId: string, uidOrName: string, newUname: string) {
        // 检查输入
        if (/^[+-]?\d+$/.test(newUname.trim()))
            throw new ValidationError(newUname,'',`用户名不能为纯数字`);
        const udoc = await UserModel.getById(domainId, +uidOrName)
            || await UserModel.getByUname(domainId, uidOrName)
            || await UserModel.getByEmail(domainId, uidOrName);
        if (!udoc)
            throw new UserNotFoundError(uidOrName);
        const udoc2 = await UserModel.getById(domainId, +newUname)
            || await UserModel.getByUname(domainId, newUname)
            || await UserModel.getByEmail(domainId, newUname);
        if (udoc2)
            throw new UserAlreadyExistError(newUname);

        if ((udoc.hasPriv(PRIV.PRIV_SET_PERM) || udoc.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) && udoc._id !== this.user._id) {
            this.checkPriv(PRIV.PRIV_ALL);
        }

        // 修改用户名
        await UserModel.setUname(udoc._id, newUname);
        this.response.redirect = this.url('user_edit',{uid: udoc._id});
    }
}

//展示所有消息
class ManageMessageHandler extends Handler {
    @requireSudo
    @query('uid', Types.Int, true)
    @query('page', Types.PositiveInt, true)
    async get(domainId: string,uid = 0, page = 1) {
        const udoc = await UserModel.getById(domainId, uid);
        const filter = uid === 0 ? MessageModel.coll.find().sort({ _id: -1 }) : MessageModel.getMulti(uid).sort({ _id: -1 });
        const [mdocs, upcount] = await this.paginate(filter,page,10);

        // 获取所有相关的用户信息
        const uids = new Set<number>([
            ...mdocs.map((mdoc) => mdoc.from),
            ...mdocs.flatMap((mdoc) => mdoc.to),  // flatMap 处理数组
        ]);

        const udict = await UserModel.getList(domainId, Array.from(uids));

        this.response.template = 'manage_messages.html'; // 返回此页面
        this.response.body = { uid, mdocs, upcount, page, udict };
    }

    //删除消息
    @requireSudo
    @param('id', Types.ObjectId)
    async postDelete(domainId: string, id: ObjectId) {
        const message = await MessageModel.get(id);
        if (!message) throw new MessageNotFoundError(id);
        await MessageModel.del(id);
        this.response.body = { success: true };
    }
}

class ManageFilesHandler extends Handler {
    @requireSudo
    @query('page', Types.PositiveInt, true)
    async get(domainId: string, page = 1) {

        const [dudocs, upcount] = await this.paginate(
            UserModel.getMulti({ '_files.0': { $exists: true } }),
            page,
            'ranking'
        );
        const udict = await UserModel.getList(domainId, dudocs.map((x) => x._id));
        const udocs = dudocs.map((x) => udict[x._id]);
        this.response.template = 'manage_files.html'; // 返回此页面
        this.response.body = { udocs, upcount, page };
    }
}

class DomainImportHandler extends Handler {
    async get() {
        this.response.body.users = [];
        this.response.template = 'domain_import.html';
    }

    @param('users', Types.Content)
    @param('draft', Types.Boolean)
    async post(domainId: string, _users: string, draft: boolean) {
        const users = _users.split('\n');
        const udocs: { username: string, role: string, group: string }[] = [];
        const messages = [];

        for (const i in users) {
            const u = users[i];
            if (!u.trim()) continue;
            let [username, role, group] = u.split('\t').map((t) => t.trim());
            if (username && !role && !group) {
                const data = u.split(',').map((t) => t.trim());
                [username, role, group] = data;
            }

            if (!username) continue;

            // 验证用户是否存在
            const user = await UserModel.getByUname(domainId, username);
            if (!user) {
                messages.push(`Line ${+i + 1}: User ${username} not found.`);
                continue;
            }

            // 获取域中所有可用角色
            const availableRoles = await DomainModel.getRoles(domainId);
            const roleNames = availableRoles.map(role => role._id);
            if (role && !roleNames.includes(role)) {
                messages.push(`Line ${+i + 1}: Role ${role} does not exist.`);
                continue;
            }

            udocs.push({
                username, role, group
            });
        }
        messages.push(`${udocs.length} user records found.`);

        if (!draft) {
            const existing = await UserModel.listGroup(domainId);
            const groups: Record<string, number[]> = Object.create(null);

            for (const udoc of udocs) {
                try {
                    const user = await UserModel.getByUname(domainId, udoc.username);
                    if (!user) continue;
                    if (udoc.role)
                        await DomainModel.setUserRole(domainId, user._id, udoc.role, true);
                    if (udoc.group) {
                        groups[udoc.group] ||= [];
                        groups[udoc.group].push(user._id);
                    }
                } catch (e) {
                    messages.push(e.message);
                }
            }
            for (const name in groups) {
                const uids = groups[name];
                const current = existing.find((i) => i.name === name)?.uids || [];
                if (uids.length) await UserModel.updateGroup(domainId, name, Array.from(new Set([...current, ...uids])));
            }
        }
        this.response.body.users = udocs;
        this.response.body.messages = messages;
    }
}

//批量发送消息
class BulkMessageHandler extends Handler {
    async get() {
        this.checkPriv(PRIV.PRIV_SEND_MESSAGE);
        this.response.template = 'domain_bulk_message.html';
    }

    @param('recipients', Types.CommaSeperatedArray)
    @param('content', Types.Content)
    async post(domainId: string, recipients: string[], content: string) {
        this.checkPriv(PRIV.PRIV_SEND_MESSAGE);

        const uids = new Set<number>();
        const groups = await UserModel.listGroup(domainId);

        for (const recipient of recipients) {
          const trimmed = recipient.trim();
          if (!trimmed) continue;

          const group = groups.find((g) => g.name === trimmed);
          if (group) {
              for (const uid of group.uids) uids.add(uid);
          } else {
              const uid = parseInt(trimmed, 10);
              if (!Number.isNaN(uid)){
                  const udoc = await UserModel.getById(domainId, uid);
                  if (udoc) uids.add(uid);
              }
          }
        }

        if (!uids.size)
            throw new ValidationError('recipients');

        await MessageModel.send(
            this.user._id,
            Array.from(uids),
            content,
            MessageModel.FLAG_UNREAD
        );
        this.back();
        this.response.body = { success: true };
    }
} 

// ===== 异地登录安全提醒 =====
// 登录成功时记录本次登录的 IP 归属地，与上一次登录比对；
// 若归属地（国家 + 城市）发生变化，则给该用户挂一条待弹窗记录，
// 用户回到任意页面时由页脚脚本请求 /login-guard/check 拿到并弹窗提示。
const LOGIN_GUARD_COLL = 'loginGuard';
const LOGIN_GUARD_MARKER = 'hydro-login-guard';
const LOGIN_GUARD_NOTIFY_UID = 2; // 异地登录时给哪个 uid 发站内信（默认超级管理员 uid 2）

/** 解析「向哪些管理员发站内信」，默认 uid 2 */
function notifyUids(selfUid: number) {
    const raw = cfgStr('login-guard.notifyUids', String(LOGIN_GUARD_NOTIFY_UID));
    const uids = raw.split(/[,，\s]+/)
        .map((x) => parseInt(x, 10))
        .filter((x) => Number.isSafeInteger(x) && x > 0);
    return Array.from(new Set(uids)).filter((x) => x !== selfUid);
}

const TZ_CN = 'Asia/Shanghai';

function fmtTime(d: Date) {
    try {
        return d.toLocaleString('zh-CN', { timeZone: TZ_CN, hour12: false });
    } catch (e) {
        return d.toISOString();
    }
}

/** 给管理员发站内信（失败不影响登录，只打日志） */
async function notifyAdmins(uid: number, uname: string, prev: any, cur: any, prevIp: string, curIp: string) {
    const targets = notifyUids(uid);
    if (!targets.length) return;
    const content = [
        '【安全提醒】检测到异地登录',
        '',
        `用户：${uname}（UID ${uid}）`,
        `上次登录：${prev.key}（IP ${prevIp}）`,
        `本次登录：${cur.key}（IP ${curIp}）`,
        `时间：${fmtTime(new Date())}`,
        '',
        '若非本人操作，请及时联系该用户核实，并检查其账号安全。',
    ].join('\n');
    try {
        await MessageModel.send(uid, targets, content, MessageModel.FLAG_UNREAD);
        console.log('[extension] 已向管理员 %s 发送异地登录提醒', targets.join(','));
    } catch (e) {
        console.log('[extension] 发送异地登录站内信失败: %s', e.message);
    }
}

/** 登录成功后写入本次归属地，并按需生成异地登录提醒 */
async function recordLoginGeo(h: any, udoc: any) {
    try {
        const uid = udoc?._id;
        if (!uid) return;
        const curIp = h?.request?.ip;
        const prevIp = h.__loginGuardPrevIp;
        const [prev, cur] = await Promise.all([
            prevIp && prevIp !== curIp ? resolveRegion(prevIp) : Promise.resolve(null),
            resolveRegion(curIp),
        ]);
        const update: any = {
            $set: {
                uid, ip: curIp, geo: cur?.key || null, geoDisplay: cur?.display || null, at: new Date(),
            },
        };
        if (prev && cur && prev.key !== cur.key) {
            update.$set.warn = {
                from: prev.key, fromDisplay: prev.display, fromIp: prevIp,
                to: cur.key, toDisplay: cur.display, toIp: curIp, at: new Date(),
            };
            console.log(
                '[extension] 检测到异地登录 uid=%s: %s(%s) -> %s(%s) [来源:%s]',
                uid, prev.key, prevIp, cur.key, curIp, cur.source,
            );
            // 通知管理员（默认 uid 2）
            await notifyAdmins(uid, udoc.uname || String(uid), prev, cur, prevIp, curIp);
        } else {
            update.$unset = { warn: 1 };
        }
        await db.collection(LOGIN_GUARD_COLL).updateOne({ _id: uid }, update, { upsert: true });
    } catch (e) {
        console.log('[extension] 记录登录归属地失败: %s', e.message);
    }
}

/** 供前端查询：当前用户是否有“异地登录”待提醒（读取后即清除，只弹一次） */
class LoginGuardCheckHandler extends Handler {
    noCheckPermView = true;

    async get() {
        this.response.body = { ok: true, warn: null };
        const uid = this.user?._id;
        if (!uid) return;
        try {
            const doc: any = await db.collection(LOGIN_GUARD_COLL).findOne({ _id: uid });
            if (!doc?.warn) return;
            this.response.body.warn = {
                from: doc.warn.fromDisplay || doc.warn.from,
                fromIp: doc.warn.fromIp,
                to: doc.warn.toDisplay || doc.warn.to,
                toIp: doc.warn.toIp,
                at: doc.warn.at,
            };
            await db.collection(LOGIN_GUARD_COLL).updateOne({ _id: uid }, { $unset: { warn: 1 } });
        } catch (e) {
            console.log('[extension] 异地登录检查失败: %s', e.message);
        }
    }
}

// 注入到全站页脚（ui-default.footer_extra_html）的脚本，必须压成单行
const LOGIN_GUARD_JS = [
    '<script>',
    `/*${LOGIN_GUARD_MARKER}*/`,
    '(function(){',
    `var M='${LOGIN_GUARD_MARKER}';`,
    `function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}`,
    'function show(w){',
    `var mask=document.createElement('div');`,
    `mask.style.cssText='position:fixed;left:0;top:0;right:0;bottom:0;background:rgba(0,0,0,.45);z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:20px;box-sizing:border-box;';`,
    `var box=document.createElement('div');`,
    `box.style.cssText='background:#fff;color:#243044;max-width:460px;width:100%;border-radius:12px;box-shadow:0 12px 40px rgba(0,0,0,.28);padding:22px 24px;font-size:14px;line-height:1.75;font-family:inherit;';`,
    `box.innerHTML='<div style="font-size:17px;font-weight:700;margin-bottom:10px;color:#b3261e;">安全提醒：检测到异地登录</div>'`,
    `+'<div>您的账号本次登录的地点与上一次不同，请确认是否为您本人操作。</div>'`,
    `+'<div style="margin:12px 0;padding:10px 12px;background:#f5f6f8;border-radius:8px;font-size:13px;">上次登录：<b>'+esc(w.from)+'</b>（IP '+esc(w.fromIp)+'）<br>本次登录：<b>'+esc(w.to)+'</b>（IP '+esc(w.toIp)+'）</div>'`,
    `+'<div style="color:#b3261e;">如非本人操作，请立即修改密码，并检查账号的登录记录。</div>'`,
    `+'<div style="margin-top:18px;text-align:right;">'`,
    `+'<a href="/home/security" style="display:inline-block;padding:7px 14px;margin-right:8px;border-radius:6px;border:1px solid #c9ced6;color:#243044;text-decoration:none;font-size:13px;">修改密码</a>'`,
    `+'<button type="button" id="'+M+'-ok" style="padding:7px 16px;border-radius:6px;border:0;background:#2f6fed;color:#fff;font-size:13px;cursor:pointer;">我知道了</button>'`,
    `+'</div>';`,
    'mask.appendChild(box);document.body.appendChild(mask);',
    `var ok=document.getElementById(M+'-ok');if(ok)ok.onclick=function(){if(mask.parentNode)mask.parentNode.removeChild(mask);};`,
    `mask.addEventListener('click',function(e){if(e.target===mask&&mask.parentNode)mask.parentNode.removeChild(mask);});`,
    '}',
    'function check(){',
    `if(location.hash==='#login-guard-demo'){show({from:'中国 浙江省 杭州',fromIp:'223.5.5.5',to:'中国 北京市',toIp:'1.2.4.8'});return;}`,
    `fetch('/login-guard/check?_='+Date.now(),{credentials:'same-origin',headers:{'Accept':'application/json'}})`,
    '.then(function(r){return r.ok?r.json():null;})',
    '.then(function(d){if(d&&d.warn)show(d.warn);})',
    '.catch(function(){});',
    '}',
    `if(document.readyState==='loading')window.addEventListener('DOMContentLoaded',check,{once:true});else check();`,
    '})();',
    '</script>',
].join('');

/** 去掉页脚里上一次注入的提醒脚本（保持其它自定义内容不动） */
function stripLoginGuard(raw: string) {
    return raw.split('\n').filter((line) => !line.includes(LOGIN_GUARD_MARKER)).join('\n').trim();
}

/** 把提醒脚本写进系统设置 ui-default.footer_extra_html（保留用户已有内容，脚本升级时自动替换） */
async function ensureLoginGuardFooter() {
    try {
        const key = 'ui-default.footer_extra_html';
        const raw = String((SystemModel as any).get(key) || '');
        const kept = stripLoginGuard(raw);
        const next = kept ? `${kept}\n${LOGIN_GUARD_JS}` : LOGIN_GUARD_JS;
        if (next === raw) return;
        await (SystemModel as any).set(key, next, false);
        console.log('[extension] 异地登录提示脚本已注入页脚 (ui-default.footer_extra_html)');
    } catch (e) {
        console.log('[extension] 注入异地登录提示脚本失败: %s', e.message);
    }
}

// 配置项及路由
export async function apply(ctx: Context) {
    await ensureLoginGuardFooter();

    // 登录前：先记住上一次的登录 IP（successfulAuth 里紧接着就会把 loginip 覆盖成本次 IP）
    ctx.on('auth/before-login', (h: any, udoc: any) => {
        try {
            h.__loginGuardPrevIp = udoc?._loginip || udoc?.loginip || '';
        } catch (e) { /* ignore */ }
    });

    // 登录成功：记录本次归属地并比对上一次
    ctx.on('auth/login', async (h: any, udoc: any) => {
        if (h.__loginGuardDone) return;
        h.__loginGuardDone = true;
        await recordLoginGeo(h, udoc);
    });
    ctx.inject(['setting'], (c) => {
        c.setting.AccountSetting(
            SettingModel.Setting('setting_info', 'olduname', '', 'text', '姓名', null, 3)
        );
        // 异地登录提醒相关设置（在「系统设置」里改）
        c.setting.SystemSetting(
            SettingModel.Setting(
                'login-guard', 'login-guard.onlineProvider', 'qq',
                [
                    ['qq', '腾讯位置服务（需 Key，国内最准，10000次/日免费）'],
                    ['pconline', '太平洋电脑网（免 Key，响应最快）'],
                    ['ipapi', 'ip-api.com（免 Key，45次/分钟）'],
                    ['off', '关闭（不再做归属地比对）'],
                ],
                '在线 IP 归属地接口',
                '归属地一律走线上接口（插件已不再内置离线库）；选「关闭」则不再比对登录地点、不提示异地登录',
            ),
            SettingModel.Setting(
                'login-guard', 'login-guard.onlineKey', '', 'text',
                '在线接口 Key', '选择腾讯位置服务时，填在 lbs.qq.com 申请的 Key；其它服务留空即可',
            ),
            SettingModel.Setting(
                'login-guard', 'login-guard.notifyUids', String(LOGIN_GUARD_NOTIFY_UID), 'text',
                '异地登录通知的管理员 UID', '检测到异地登录时给这些管理员发站内信，多个用逗号分隔，默认 2',
            ),
        );
    });

    ctx.on('handler/before/DomainRank#get', async (h) => {
        const { domainId, groupName } = h.args;
        const page = parseInt(h.args.page, 10) || 1;
        let filter = { uid: { $gt: 1 }, rp: { $gt: 0 } };
        const groups = await UserModel.listGroup(domainId);
        if (groupName) {
            const groupInfo = groups.find(g => g.name === groupName);
            if (groupInfo) {
                filter.uid = { $in: groupInfo.uids };
            }
        }
        const [dudocs, upcount] = await h.paginate(
            DomainModel.getMultiUserInDomain(domainId, filter).sort({ rp: -1 }),
            page,
            'ranking'
        );
        const udict = await UserModel.getList(domainId, dudocs.map((dudoc) => dudoc.uid));
        const udocs = dudocs.map((i) => udict[i.uid]);
        h.response.template = 'ranking.html';
        h.response.body = { udocs, upcount, page, groupName, groups };
        return 'after';
    });

    ctx.on('handler/before/SwitchAccount#get', async (h) => {
        const { uid, domainId } = h.args;
        const targetUser = await UserModel.getById(domainId, uid);

        // 检查权限限制：如果当前用户没有PRIV_ALL，不能切换到有PRIV_ALL的用户
        if (!h.user.hasPriv(PRIV.PRIV_ALL) && targetUser.hasPriv(PRIV.PRIV_ALL)) {
            throw new PrivilegeError(PRIV.PRIV_ALL);
        }
    });

    const systemHandlers = ['SystemScriptHandler', 'SystemUserPrivHandler', 'SystemSettingHandler', 'SystemConfigHandler' ];
    systemHandlers.forEach(handlerName => {
        ctx.server.applyMixin(handlerName, {
            async prepare() {
                this.checkPriv(PRIV.PRIV_ALL);
            }
        });
    });

    ctx.Route('manage_users', '/manage/users', ManageUsersHandler, PRIV.PRIV_EDIT_SYSTEM);
    ctx.Route('manage_files', '/manage/files', ManageFilesHandler, PRIV.PRIV_EDIT_SYSTEM);
    ctx.Route('manage_messages', '/manage/messages', ManageMessageHandler, PRIV.PRIV_ALL);
    ctx.Route('manage_unamechange', '/manage/unamechange', ManageUnameChangeHandler, PRIV.PRIV_EDIT_SYSTEM);
    ctx.Route('manage_user_edit', '/user/:uid/edit', ManageUserEditHandler, PRIV.PRIV_EDIT_SYSTEM);
    ctx.Route('domain_import','/domain/import', DomainImportHandler,PERM.PERM_EDIT_DOMAIN);
    ctx.Route('domain_bulk_message', '/domain/bulk_message', BulkMessageHandler, PRIV.PRIV_SET_PERM);
    ctx.Route('login_guard_check', '/login-guard/check', LoginGuardCheckHandler);
    ctx.injectUI('DomainManage', 'domain_import',{ family: 'Access Control', icon: 'user' });
    ctx.injectUI('DomainManage', 'domain_bulk_message',{ family: 'Access Control', icon: 'send' });
    ctx.injectUI('ControlPanel', 'manage_users');
    ctx.injectUI('ControlPanel', 'manage_files');
    ctx.injectUI('ControlPanel', 'manage_messages');
    ctx.i18n.load('zh', {
        manage_users: '用户管理',
        manage_files: '文件管理',
        manage_messages: '消息管理',
        manage_unamechange: '修改用户名',
        manage_user_edit: '修改用户',
        domain_import: '批量设置用户权限',
        domain_bulk_message: '批量发送消息',
    });
}
