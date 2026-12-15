"""Error taxonomy shared by services, tools and the harness.

`retryable` decides whether the harness retries. Validation and permission
errors are never retried.
"""
from __future__ import annotations


class ServiceError(Exception):
    code = "service_error"
    retryable = False
    user_message = "Something went wrong while talking to a company system."

    def __init__(self, message: str = "", *, detail: dict | None = None):
        super().__init__(message or self.user_message)
        self.detail = detail or {}


class TransientServiceError(ServiceError):
    code = "service_unavailable"
    retryable = True
    user_message = "A company system is temporarily unavailable."


class ToolTimeoutError(TransientServiceError):
    code = "timeout"
    user_message = "A company system took too long to respond."


class DatabaseFailure(TransientServiceError):
    code = "database_failure"
    user_message = "The records database had a problem."


class InvalidBackendResponse(TransientServiceError):
    code = "invalid_response"
    user_message = "A company system returned an unexpected response."


class ApprovalServiceUnavailable(TransientServiceError):
    code = "approval_unavailable"
    user_message = "The approval service is temporarily unavailable."


class PermissionDenied(ServiceError):
    code = "permission_denied"
    user_message = "You don't have permission to do that."


class ValidationFailure(ServiceError):
    code = "validation_error"
    user_message = "Some details are not valid."


class NotFound(ServiceError):
    code = "not_found"
    user_message = "I couldn't find that record."


class ConfirmationRequired(ServiceError):
    code = "confirmation_required"
    user_message = "This action needs your explicit confirmation first."


class WorkflowStateError(ServiceError):
    code = "invalid_workflow_state"
    user_message = "That action isn't possible at this stage of the workflow."


class ExecutionLimitExceeded(ServiceError):
    code = "execution_limit"
    user_message = "The assistant hit its execution limit for this request."
