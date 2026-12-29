"""Restartable replacement state machine; adapters must enforce exact remote identity.

Intent is persisted before each remote mutation. An ambiguous upload or parse is
never retried without a read-back that proves the operation's outcome.
"""
import hashlib


def replace_order(store, remote, order):
    order_id=order['order_id']; old_id=order['old_document_id']; content=order['content']
    fingerprint=order['fingerprint']; metadata=order['metadata']
    if not order_id or not old_id or not order.get('old_fingerprint') or not content or not isinstance(metadata,dict):
        raise ValueError('订单替换参数不完整')
    if hashlib.sha256(content.encode('utf-8')).hexdigest()!=fingerprint:
        raise ValueError('订单正文指纹不一致')
    staging=order_id+'__staging_'+fingerprint[:16]
    state=store.load(order_id)
    if state is None:
        remote.assert_original(order_id,old_id,order['old_fingerprint'])
        store.save(order_id,'upload_intent',None)
        state=('upload_intent',None)
    phase,new_id=state
    if phase=='upload_intent':
        existing=remote.find_staging(staging)
        if existing is None:
            if store.was_upload_attempted(order_id):
                raise RuntimeError('暂存上传结果不明，停止以便核实')
            store.mark_upload_attempted(order_id)
            existing=remote.upload_staging(staging,content)
        new_id=existing
        remote.verify_source(new_id,fingerprint)
        store.save(order_id,'uploaded',new_id);phase='uploaded'
    if phase=='uploaded':
        remote.disable_staging(staging,new_id)
        remote.set_metadata(new_id,metadata)
        store.save(order_id,'parse_intent',new_id);phase='parse_intent'
    if phase=='parse_intent':
        status=remote.parse_status(staging,new_id)
        if status=='unstarted':
            if store.was_parse_attempted(order_id):
                raise RuntimeError('解析请求结果不明，停止以便核实')
            store.mark_parse_attempted(order_id)
            remote.start_parse(new_id)
        elif status not in ('running','completed'):
            raise RuntimeError('暂存文档解析状态异常')
        remote.wait_and_verify(staging,new_id,content,metadata)
        store.save(order_id,'ready',new_id);phase='ready'
    if phase=='ready':
        remote.assert_staged(staging,new_id,fingerprint,content,metadata)
        remote.assert_original(order_id,old_id,order['old_fingerprint'])
        store.save(order_id,'delete_intent',new_id);phase='delete_intent'
    if phase=='delete_intent':
        remote.assert_staged(staging,new_id,fingerprint,content,metadata)
        existing=remote.find_original(order_id)
        if existing is not None:
            if existing!=old_id:raise RuntimeError('原文档已变化，停止替换')
            remote.verify_source(old_id,order['old_fingerprint'])
            remote.delete_original(old_id)
        if remote.find_original(order_id) is not None:raise RuntimeError('原文档删除未确认')
        store.save(order_id,'activate_intent',new_id);phase='activate_intent'
    if phase=='activate_intent':
        remote.activate_or_verify(staging,order_id,new_id)
        remote.verify_final(order_id,new_id,fingerprint,content,metadata)
        store.save(order_id,'verified',new_id);phase='verified'
    if phase!='verified':raise RuntimeError('订单替换状态无效')
    remote.verify_final(order_id,new_id,fingerprint,content,metadata)
    return new_id
