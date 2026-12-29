"""Durable progress for the single-host ABI historical order initializer."""
import fcntl
import json
import os
import sqlite3

STATES = {'pending', 'uploading', 'uploaded', 'parsing', 'verified'}

class ProgressStore:
    def __init__(self, path):
        self.path = os.fspath(path)
        self.lock = None
        self.db = None

    def __enter__(self):
        fd = os.open(self.path + '.lock', os.O_RDWR | os.O_CREAT, 0o600)
        self.lock = os.fdopen(fd, 'r+')
        try:
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            self.lock.close()
            self.lock = None
            raise RuntimeError('订单初始化任务已在运行')
        fd = os.open(self.path, os.O_RDWR | os.O_CREAT, 0o600)
        os.close(fd)
        self.db = sqlite3.connect(self.path)
        self.db.execute('PRAGMA journal_mode=WAL')
        self.db.execute('PRAGMA synchronous=FULL')
        self.db.executescript('''
            CREATE TABLE IF NOT EXISTS manifest (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS orders (
                order_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL,
                content TEXT NOT NULL, metadata TEXT NOT NULL,
                state TEXT NOT NULL CHECK(state IN ('pending','uploading','uploaded','parsing','verified')),
                document_id TEXT
            );
        ''')
        self.db.commit()
        return self

    def create_manifest(self, info, orders):
        if self.db.execute('SELECT COUNT(*) FROM manifest').fetchone()[0] or self.db.execute('SELECT COUNT(*) FROM orders').fetchone()[0]:
            raise RuntimeError('初始化清单已存在，不能覆盖')
        required = ('dataset_id', 'cutoff_day', 'source_count', 'historical_count')
        if any(k not in info for k in required) or info['historical_count'] != len(orders):
            raise ValueError('初始化清单数量或配置无效')
        with self.db:
            self.db.executemany('INSERT INTO manifest(key,value) VALUES (?,?)', [(k, json.dumps(v, ensure_ascii=False)) for k, v in info.items()])
            for order in orders:
                if not order.get('order_id') or not order.get('fingerprint') or not order.get('content') or not isinstance(order.get('metadata'), dict):
                    raise ValueError('订单内容或指纹无效')
                self.db.execute('INSERT INTO orders VALUES (?,?,?,?,?,NULL)', (order['order_id'], order['fingerprint'], order['content'], json.dumps(order['metadata'], ensure_ascii=False), 'pending'))

    def save(self, order_id, state, document_id):
        if state not in STATES or (state in {'uploaded', 'parsing', 'verified'} and not document_id):
            raise ValueError('初始化状态或文档 ID 无效')
        with self.db:
            current = self.db.execute('SELECT state,document_id FROM orders WHERE order_id=?', (order_id,)).fetchone()
            if current is None:
                raise RuntimeError('初始化订单不存在')
            allowed = {'pending': {'uploading','uploaded'}, 'uploading': {'uploading','uploaded'}, 'uploaded': {'uploaded','parsing'}, 'parsing': {'uploaded','parsing','verified'}, 'verified': {'verified'}}
            if state not in allowed[current[0]] or (current[1] is not None and current[1] != document_id):
                raise RuntimeError('初始化状态倒退或文档 ID 不一致')
            self.db.execute('UPDATE orders SET state=?, document_id=? WHERE order_id=?', (state, document_id, order_id))

    def counts(self):
        return dict(self.db.execute('SELECT state, COUNT(*) FROM orders GROUP BY state'))

    def __exit__(self, *_):
        if self.db:
            self.db.close()
        if self.lock:
            fcntl.flock(self.lock, fcntl.LOCK_UN)
            self.lock.close()
