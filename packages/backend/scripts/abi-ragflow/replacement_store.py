"""Persist replacement operation intent before each non-read API call."""
import sqlite3

class ReplacementStore:
    def __init__(self,db):
        self.db=db
        self.db.execute('CREATE TABLE IF NOT EXISTS replacements (order_id TEXT PRIMARY KEY, phase TEXT NOT NULL, new_id TEXT, upload_attempted INTEGER NOT NULL DEFAULT 0, parse_attempted INTEGER NOT NULL DEFAULT 0)')
        self.db.commit()
    def load(self,key):return self.db.execute('SELECT phase,new_id FROM replacements WHERE order_id=?',(key,)).fetchone()
    def save(self,key,phase,doc):
        allowed={'upload_intent':{'uploaded'},'uploaded':{'parse_intent'},'parse_intent':{'ready'},'ready':{'delete_intent'},'delete_intent':{'activate_intent'},'activate_intent':{'verified'},'verified':{'verified'}}
        previous=self.load(key)
        if previous is None:
            if phase!='upload_intent' or doc is not None:raise RuntimeError('替换初始状态无效')
            with self.db:self.db.execute('INSERT INTO replacements(order_id,phase,new_id) VALUES(?,?,?)',(key,phase,doc))
            return
        if phase not in allowed.get(previous[0],set()) or (previous[1] is not None and previous[1]!=doc):raise RuntimeError('替换进度不一致')
        with self.db:self.db.execute('UPDATE replacements SET phase=?,new_id=? WHERE order_id=?',(phase,doc,key))
    def _flag(self,key,field):
        if field not in ('upload_attempted','parse_attempted'):raise ValueError('无效标记')
        row=self.db.execute('SELECT '+field+' FROM replacements WHERE order_id=?',(key,)).fetchone()
        if not row:raise RuntimeError('替换进度不存在')
        return bool(row[0])
    def _mark(self,key,field):
        if field not in ('upload_attempted','parse_attempted'):raise ValueError('无效标记')
        with self.db:
            result=self.db.execute('UPDATE replacements SET '+field+'=1 WHERE order_id=? AND '+field+'=0',(key,))
            if result.rowcount!=1:raise RuntimeError('请求状态异常')
    def was_upload_attempted(self,key):return self._flag(key,'upload_attempted')
    def mark_upload_attempted(self,key):self._mark(key,'upload_attempted')
    def was_parse_attempted(self,key):return self._flag(key,'parse_attempted')
    def mark_parse_attempted(self,key):self._mark(key,'parse_attempted')
