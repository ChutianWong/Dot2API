import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {randomBytes} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {digest, equal, expired} from './http.mjs'

const random = () => randomBytes(32).toString('base64url')
export const stateHome = () => path.resolve(process.env.DOT2API_HOME || path.join(os.homedir(),'.config','dot2api'))
export function freshKeys() {
  return {owner:'d2o_' + random(),mcp:'d2w_' + random(),pair:'d2p_' + random(),encryption:random()}
}

export function initialize(dir=stateHome()) {
  fs.mkdirSync(dir,{recursive:true, mode:0o700})
  if (!fs.lstatSync(dir).isDirectory()) throw Error('Use a regular state directory.')
  const name=path.join(dir, 'operator.json')
  // An existing state file is never overwritten, even on a second init.
  fs.writeFileSync(name,JSON.stringify(freshKeys(),null,2)+'\n',{mode:0o600,flag:'wx'})
  return name
}

export function readKeys(dir=stateHome()) {
  const name = path.join(dir,'operator.json')
  if (!fs.lstatSync(name).isFile()) throw Error('Operator configuration must be a regular file.')
  const keys = JSON.parse(fs.readFileSync(name,'utf8'))
  for (const [k,prefix] of [['owner','d2o_'],['mcp','d2w_'],['pair','d2p_'],['encryption','']]) {
    const value = keys[k]
    if (typeof value !== 'string' || !value.startsWith(prefix) || !/^[\w-]{43}$/.test(value.slice(prefix.length))) {
      throw Error('Invalid local key file.')
    }
  }
  return keys
}

export function openState(dir) {
  const db=new DatabaseSync(dir ? path.join(dir,'queue.sqlite') : ':memory:')
  db.exec('PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON; PRAGMA trusted_schema=OFF;')
  return db
}

// Membership is managed only from the local CLI. The public API has no path
// for installing an app, adding a key, or changing someone's role.
export function principals(db, keys) {
  db.exec('CREATE TABLE IF NOT EXISTS member_keys (label TEXT PRIMARY KEY, digest TEXT NOT NULL UNIQUE)')
  const member = db.prepare('SELECT label FROM member_keys WHERE digest=?')
  const insert = db.prepare('INSERT INTO member_keys(label,digest) VALUES(?,?)')
  const remove = db.prepare('DELETE FROM member_keys WHERE label=?')
  const list = db.prepare('SELECT label FROM member_keys ORDER BY label')
  return {
    add(label) {
      if (typeof label !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(label)) throw Error('Invalid member label.')
      const key='d2m_'+random()
      insert.run(label,digest(key))
      return key
    },
    remove(label) { return remove.run(label).changes > 0 },
    list() { return list.all().map(row=>row.label) },
    resolve(token) {
      if (equal(token,keys.owner)) return {role:'owner',model:'dot',id:'owner'}
      if (token && token.startsWith('d2m_')) {
        const hash = digest(token)
        if (member.get(hash)) return {role:'member',model:'text',id:hash}
      }
      throw expired()
    },
  }
}
