# Participant guide: use the shared AI models from SageMaker

This guide takes you from signing in to your assigned AWS account to receiving
a model response in a Jupyter notebook. Your notebook runs on **ml.t3.medium**.
The models run centrally in the trainer's AWS account; you do not download model
weights or create model endpoints in your account.

## 1. What you need from the trainer

- Your assigned AWS sign-in details and training region.
- The approved SageMaker notebook execution-role name for your account.
- Your individual **client bearer token**. Keep it private.
- The files **client.py** and **client_notebook.ipynb** supplied with this guide.
- The API base URL below, unless the trainer supplies a replacement:

```text
https://xx4lkkfdshelvaijvfhzaoclae0ajbwl.lambda-url.us-east-1.on.aws
```

The API URL is shared; each participant uses their own token. Your token is not
your AWS password, AWS access key, or a Hugging Face token. You do not need AWS
credentials or a cross-account role in your Python code to call this API.
Your AWS login still needs permission to create/open the notebook instance and
pass the approved notebook execution role.

## 2. Open SageMaker AI in your AWS account

1. Sign in using the AWS account/access portal assigned to you by the trainer.
2. Check the account menu at the top right to confirm you are in your participant
   account. Do not use the trainer's hosting account.
3. Choose the trainer's specified region. If none is specified, use **US East
   (N. Virginia) — us-east-1** for this exercise.
4. In the AWS console search bar, type **SageMaker AI** and open **Amazon SageMaker AI**.
5. In the left navigation, expand **Notebooks**, if shown, and choose
   **Notebook instances**.

This guide uses a **SageMaker Notebook Instance** to provide the JupyterLab UI
and the requested ml.t3.medium compute. You do not need to create a Studio domain
or a Studio space. If the console opens on a Studio welcome page, use the left
navigation to locate Notebook instances. Console labels may vary slightly.

## 3. Create your ml.t3.medium notebook instance

Select **Create notebook instance** and enter these settings:

| Setting | What to select |
|---|---|
| Notebook instance name | A unique name such as `participant-01-notebook`; use your participant number |
| Notebook instance type | **ml.t3.medium** |
| Platform / JupyterLab version | Amazon Linux 2023 with JupyterLab 4; choose `notebook-al2023-v2` for Python 3.12 if offered, or the supported `notebook-al2023-v1` default |
| Volume size | Keep the default for this lightweight client exercise |
| Lifecycle configuration | None unless the trainer provides one |
| IAM role | **Use an existing role** and select the execution role provided by the trainer |
| Network | Use the trainer-approved settings; requirements below |
| Git repository | None required |

Do not substitute a GPU or larger instance if ml.t3.medium is unavailable. Ask
the trainer to check the participant account's **notebook instance usage quota**
for ml.t3.medium in your selected region. This is separate from the hosting
account's endpoint quota.

For networking, your notebook needs outbound HTTPS access to the API URL and
Python package downloads. For a basic training account where permitted, leave
the optional VPC selection unset and keep direct internet access enabled. If the
trainer requires a VPC/subnet/security group, use exactly those supplied values;
the network must provide suitable outbound access. Do not change organization
network controls to bypass a restriction. A private notebook with no internet
egress cannot reach this public API just because it is hosted in AWS.

If no approved IAM role is listed, stop and ask the trainer to provide one. Do
not create an administrator role or use the hosting account's endpoint role.

Select **Create notebook instance**. In the notebook-instance list, wait for the
status to change from **Pending** to **InService**. If it shows **Failed**, open
the instance details and share the failure reason with the trainer.

## 4. Open JupyterLab and upload the two files

1. In the notebook-instance list, find your InService instance.
2. Select **Open JupyterLab**. If only **Open Jupyter** is offered, use it; the
   notebook code is the same, although upload/menu locations differ.
3. Allow the browser to open the new tab if a pop-up blocker appears.
4. In JupyterLab's left file browser, create a folder named **training-api** and
   double-click it. Use the New Folder toolbar button or the file-browser menu.
   Keep your work within the persistent `/home/ec2-user/SageMaker` directory
   (normally the notebook-instance file browser's starting area).
5. Click **Upload Files** (up-arrow icon) and upload both `client.py` and
   `client_notebook.ipynb` from the participant ZIP you extracted on your computer.
6. Confirm that both files appear in the **same folder**.
7. Double-click `client_notebook.ipynb`. Select a **Python 3** kernel if prompted.
   A Python 3/conda_python3 kernel is sufficient; no PyTorch or GPU kernel is needed.

In the classic Jupyter UI, use **Upload**, select each file, and confirm its
upload before opening the notebook. If you prefer to create a blank notebook,
choose **File → New → Notebook → Python 3** in the same folder and use the cells
in the next section.

**Important:** client.py must be uploaded inside your SageMaker notebook
environment. Having it only on your laptop or on the trainer's build host is
not sufficient. Do not run `pip install client`.

## 5. Connect to the API

Run cells with **Shift+Enter**. Complete each step before continuing.

### Cell 1 — install the small HTTP dependency

```python
%pip install requests
```

If installation says a kernel restart is required, use **Kernel → Restart Kernel**,
then run the remaining cells. You do not need to install torch, transformers,
Hugging Face libraries, or the SageMaker SDK for this exercise.

### Cell 2 — verify client.py is available

```python
from pathlib import Path

print('Working folder:', Path.cwd())
print('client.py found:', Path('client.py').is_file())
```

Expected: **client.py found: True**. If False, upload/move client.py into the
printed working folder, then rerun the cell.

### Cell 3 — enter your token and check available models

```python
import getpass
import uuid
from client import TrainingClient

API_BASE_URL = 'https://xx4lkkfdshelvaijvfhzaoclae0ajbwl.lambda-url.us-east-1.on.aws'

api = TrainingClient(
    API_BASE_URL,
    getpass.getpass('Client bearer token: ').strip(),
)

print(api.models())
```

Paste **only your token** at the prompt and press Enter. Do not include quotes,
the word Bearer, or extra spaces. Input is hidden; dots or no visible characters
are normal. Never put the token directly into a saved code cell.

Expected output during an open training session:

```python
{
    'models': ['qwen25-7b', 'qwen3-4b', 'qwen2-vl-7b', 'llama31-8b'],
    'accepting': True
}
```

If **accepting is False**, authentication worked but the trainer has not opened
submissions. Wait for the trainer; do not recreate your notebook or any endpoints.

## 6. Choose a model and submit a text prompt

Use the exact **API model ID** from this table. Do not use the Hugging Face ID or
the SageMaker endpoint name in `model=`.

| API model ID | Model | Input |
|---|---|---|
| `qwen25-7b` | Qwen2.5-7B-Instruct | Text |
| `qwen3-4b` | Qwen3-4B-Instruct-2507 | Text |
| `llama31-8b` | Llama-3.1-8B-Instruct | Text |
| `qwen2-vl-7b` | Qwen2-VL-7B-Instruct | Image plus text; use section 7 |

The API automatically distributes Qwen2.5 requests between its two hosted
endpoints. You do not need to choose endpoint 01 or 02.

### Cell 4 — prepare a new text request

```python
model_id = 'qwen25-7b'  # Or 'qwen3-4b' or 'llama31-8b'
prompt = 'Explain machine learning in one sentence.'
request_id = uuid.uuid4().hex

print('Request ID:', request_id)
```

### Cell 5 — submit the request

```python
job = api.submit(
    model=model_id,
    prompt=prompt,
    max_new_tokens=32,
    request_id=request_id,
)

job_id = job['job_id']
print('Job ID:', job_id)
print('Status:', job['status'])
```

Expected: a job ID and a status such as **PENDING**. The service queues your request
while the model is busy. Keep the job ID so you can check it after an interruption.

### Cell 6 — wait for and display the answer

```python
result = api.wait(job_id)

print('Status:', result['status'])
if result['status'] == 'COMPLETED':
    print(result['result']['generated_text'])
else:
    print(result.get('message', result))
```

The cell may remain busy while your request is queued/processing. With 45 people
submitting together, waiting is expected. **Submit only one outstanding request
at a time.** After completion, change model_id/prompt and run cells 4–6 again to
send a genuinely new request with a new request ID.

If cell 5 has a network error, rerun **cell 5 only**, keeping the same request_id,
model, prompt, and token count. Do not regenerate request_id for a retry. The
client also performs limited automatic retries using that same ID.

To check an existing job without a long wait:

```python
print(api.result(job_id))
```

If you restarted the kernel, reconnect using cell 3, then set `job_id` to the ID
you saved and call api.result(job_id). Do not submit a duplicate request just
because you lost the original cell output.

## 7. Optional: send an image to Qwen2-VL

First wait for your previous request to finish. Upload a small JPEG or PNG into
the same notebook folder, for example **sample.jpg**. Use a trainer-approved
image. The total request including base64 encoding must be below **4 MiB**; start
with an image below **1 MB** to leave ample room. Images must not exceed 16 megapixels.

### Image cell 1 — prepare the request

```python
import base64
from pathlib import Path

image_path = Path('sample.jpg')
assert image_path.is_file(), 'Upload sample.jpg into the notebook working folder'

image_base64 = base64.b64encode(image_path.read_bytes()).decode()
vision_request_id = uuid.uuid4().hex
print('Request ID:', vision_request_id)
```

### Image cell 2 — submit

```python
vision_job = api.submit(
    model='qwen2-vl-7b',
    prompt='Describe this image in one sentence.',
    max_new_tokens=32,
    image_base64=image_base64,
    request_id=vision_request_id,
)

vision_job_id = vision_job['job_id']
print('Job ID:', vision_job_id)
```

### Image cell 3 — display the result

```python
vision_result = api.wait(vision_job_id)

print('Status:', vision_result['status'])
if vision_result['status'] == 'COMPLETED':
    print(vision_result['result']['generated_text'])
else:
    print(vision_result.get('message', vision_result))
```

The API accepts uploaded image bytes encoded as base64, not an S3 URI, website
image URL, PDF, or video file. Retry image cell 2 with the same vision_request_id
if its response is lost; do not rerun image cell 1 to recover a submission.

## 8. Request limits and status meanings

- Use short prompts for the lab. The current maximum is 16000 characters and
  2048 model input tokens including visual tokens; either limit can reject input.
- `max_new_tokens` must be an integer from 1 to 128; start with 32. A token is a
  portion of text, not necessarily one whole word. Longer output takes more time.
- Each API call is independent; prior chat messages are not automatically remembered.
- You may use any available model, but only one job per participant may be outstanding.
- The client waits/polls; it does not hold the model locally or need GPU memory.

| Status | Meaning |
|---|---|
| SUBMITTING | Submission is being recorded or its outcome is uncertain; keep polling the same job |
| PENDING | Waiting in the queue or processing |
| COMPLETED | The answer is available |
| FAILED | Processing failed; give the trainer the job ID |
| EXPIRED | The job exceeded its allowed lifetime; contact the trainer |
| CANCELLED | The trainer stopped the session and cancelled outstanding work |

## 9. Troubleshooting

| Error/symptom | What to do |
|---|---|
| `No module named 'client'` | Upload client.py into the notebook working folder; verify with Path.cwd() and Path('client.py').is_file(). |
| `No module named 'requests'` | Run `%pip install requests` in this notebook's kernel. |
| `accepting: False` | Ask the trainer to open the training session. Your token/API connection already worked. |
| HTTP 401 | Re-enter your individual token without quotes/spaces. Ask the trainer whether it expired or was revoked. |
| HTTP 404 with `Use GET /models, POST /jobs...` | You are using the old API example. Use this guide's api.submit()/api.wait() workflow. Do not POST to /models/model-id. |
| HTTP 404 for an existing job | Check the job ID and use the same participant identity that submitted it. |
| HTTP 409 | The request ID was reused with different input. Restore the original input for a retry; use a fresh ID only for a new request. |
| HTTP 410 | The job's retention period ended; ask the trainer before starting a new request. |
| HTTP 429 | Your previous job is outstanding or the API is busy. Wait/check the earlier job; do not repeatedly generate new IDs. |
| HTTP 400 or FAILED on an image | Check image type, dimensions, size, and prompt length. Share the job ID with the trainer if needed. |
| HTTP 503 | Session is closed or there is a temporary server problem. Check api.models() and inform the trainer. |
| Connection timeout | Check the notebook's outbound internet access with the trainer. Keep your request/job ID for recovery. |
| Notebook cell stays busy | Queued inference can take time. Poll the existing job; do not assume it needs resubmission. |
| Notebook creation AccessDenied/quota error | Give the trainer the exact error and account/region. This is separate from the model API. |

When asking for help, share the model ID, job ID, status, and error text. **Do not
share your token**, AWS password, or a screenshot showing credentials.

## 10. End of the training day

1. Finish your current request before the trainer closes submissions.
2. Save your notebook and any outputs you need.
3. Restart/shut down the notebook kernel to clear the token from memory.
4. Return to **AWS console → SageMaker AI → Notebook instances**.
5. Select **your notebook instance → Actions → Stop** (or Stop on its details page).
6. Wait until the status shows **Stopped**. Closing the browser alone does not
   stop the instance. Notebook storage may still incur charges while stopped.

Next day, select the same instance and choose **Start**, wait for InService, and
open JupyterLab. Your saved files should remain. Rerun connection cells and enter
your token again. The trainer's API URL stays the same across daily endpoint
recreation; the token works until expired or revoked. Wait for accepting: True.
You do not create, delete, or restart the trainer's hosted model endpoints.

## AWS references

- [Create a SageMaker notebook instance](https://docs.aws.amazon.com/sagemaker/latest/dg/howitworks-create-ws.html)
- [Access a notebook instance](https://docs.aws.amazon.com/sagemaker/latest/dg/howitworks-access-ws.html)
- [Choose a supported JupyterLab version](https://docs.aws.amazon.com/sagemaker/latest/dg/nbi-jl-create.html)
