"""Notebook client. Only HTTPS URL and participant bearer token are needed."""
import random
import time
import uuid
from urllib.parse import urlparse
import requests


class TrainingClient:
    def __init__(self, base_url, token):
        self.base = base_url.rstrip('/')
        if urlparse(self.base).scheme != 'https':
            raise ValueError('Use the HTTPS API URL supplied by the trainer')
        self.headers = {'Authorization': 'Bearer ' + token}

    def call(self, method, path, body=None):
        for attempt in range(8):
            try:
                response = requests.request(method, self.base + path, headers=self.headers, json=body,
                                             timeout=(10, 75), allow_redirects=False)
            except (requests.Timeout, requests.ConnectionError):
                if attempt == 7:
                    raise
            else:
                if response.status_code not in (429, 500, 502, 503, 504):
                    response.raise_for_status()
                    return response.json()
                if attempt == 7:
                    response.raise_for_status()
            time.sleep(min(20, 2 ** attempt) + random.uniform(0, 2))
        raise RuntimeError('API retry limit exceeded')

    def models(self):
        return self.call('GET', '/models')

    def submit(self, model, prompt, max_new_tokens=32, image_base64=None, request_id=None):
        body = {'model': model, 'prompt': prompt, 'max_new_tokens': max_new_tokens,
                'request_id': request_id or uuid.uuid4().hex}
        if image_base64 is not None:
            body['image_base64'] = image_base64
        # call() retries this exact body and ID, preventing a duplicate submit.
        return self.call('POST', '/jobs', body)

    def result(self, job_id):
        return self.call('GET', '/jobs/' + job_id)

    def wait(self, job_id, timeout=4800):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            result = self.result(job_id)
            if result['status'] in ('COMPLETED', 'FAILED', 'CANCELLED', 'EXPIRED'):
                return result
            time.sleep(random.uniform(8, 12))
        raise TimeoutError('Notebook wait ended; the server job may continue. Poll the same job ID, do not resubmit.')
