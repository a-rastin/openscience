import logging

from rest_framework.exceptions import APIException, ParseError
from rest_framework.response import Response

logger = logging.getLogger(__name__)


def _error(reason, action, status):
    return Response({"reason": reason, "action": action}, status=status)


def private_exception_handler(exc, context):
    if isinstance(exc, ParseError):
        logger.warning("private_api_error reason=invalid_request_body")
        return _error("invalid_request_body", "submit_valid_json_body", 400)

    if isinstance(exc, APIException) and isinstance(exc.detail, dict):
        if "reason" in exc.detail and "action" in exc.detail:
            return Response(exc.detail, status=exc.status_code)

    logger.warning("private_api_error reason=temporary_failure")
    return _error("temporary_failure", "retry_with_same_request", 503)
