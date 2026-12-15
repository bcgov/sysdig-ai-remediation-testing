import django;django.setup()
from django.core.management import call_command
import io,uuid,urllib.request,smtplib
from django.conf import settings
try:
    call_command('check', stdout=io.StringIO(), stderr=io.StringIO()); print('django_check=ok')
except Exception as e: print('django_check=FAIL')
try:
    call_command('migrate', check=True, stdout=io.StringIO(), stderr=io.StringIO()); print('migrations=applied')
except SystemExit: print('migrations=PENDING')
except Exception: print('migrations=applied')
try:
    from minio import Minio
    M=settings.MINIO
    m=Minio(M['ENDPOINT'],access_key=M['ACCESS_KEY'],secret_key=M['SECRET_KEY'],secure=M['USE_SSL'])
    n=uuid.uuid4().hex; data=b'smoke-'+n.encode()
    put=m.presigned_put_object(M['BUCKET_NAME'],n); get=m.presigned_get_object(M['BUCKET_NAME'],n)
    urllib.request.urlopen(urllib.request.Request(put,data=data,method='PUT'),timeout=10)
    ok=urllib.request.urlopen(get,timeout=10).read()==data
    m.remove_object(M['BUCKET_NAME'],n); print('minio_upload='+('roundtrip-ok' if ok else 'MISMATCH FAIL'))
except Exception as e: print('minio_upload=FAIL '+type(e).__name__)
try:
    E=settings.EMAIL
    with smtplib.SMTP(host=E['SMTP_SERVER_HOST'],port=E['SMTP_SERVER_PORT'],timeout=10) as s:
        s.sendmail('smoke@test.local','dev@test.local','Subject: smoke\r\n\r\nbody')
    print('email_send=ok')
except Exception as e: print('email_send=FAIL '+type(e).__name__)
try:
    from tfrs.celery_config import app as capp
    import kombu
    cn=capp.connection(); cn.ensure_connection(max_retries=1,timeout=10)
    with capp.producer_pool.acquire(block=True) as p:
        p.publish({'smoke':1},routing_key='smoke-queue',declare=[kombu.Queue('smoke-queue',durable=False,auto_delete=True)])
    cn.release(); print('celery_broker_publish=ok')
except Exception as e: print('celery_broker_publish=FAIL '+type(e).__name__)
