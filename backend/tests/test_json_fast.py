import json

from app.utils.json_fast import ORJSONResponse


def test_response_serializes_unicode_numeric_keys_and_nonfinite_scores() -> None:
    response = ORJSONResponse({7: "Café", "nan": float("nan"), "inf": float("inf")})

    assert response.media_type == "application/json"
    assert "Café".encode() in response.body
    assert json.loads(response.body) == {"7": "Café", "nan": None, "inf": None}


def test_response_preserves_large_json_integers() -> None:
    payload = {"count": 2**70 + 1}

    assert json.loads(ORJSONResponse(payload).body) == payload
