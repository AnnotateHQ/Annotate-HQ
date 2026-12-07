"""gunicorn loads this file automatically from its working directory (/app).
The command line in the Dockerfile sets every other option."""


def post_worker_init(worker):
    # Download and verify the model checkpoint in the background as soon as
    # the worker starts, so /health can report when the service is ready.
    import model_loading

    model_loading.start_preparing()
