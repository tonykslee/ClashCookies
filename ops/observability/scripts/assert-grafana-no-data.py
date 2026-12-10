#!/usr/bin/env python3
"""Assert that a Grafana /api/ds/query response carries no metric data.

Grafana reports "no data" either as an empty series or as samples whose metric
value is null next to a real timestamp, so time columns are ignored. Anything
else that is non-null, including numeric zero, is data. Error and malformed
responses fail rather than counting as empty.

Usage: assert-grafana-no-data.py RESPONSE_JSON
"""

import json
import sys


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def check_frame(frame):
    require(isinstance(frame, dict), "frame is not an object")
    schema = frame.get("schema")
    data = frame.get("data")
    require(isinstance(schema, dict), "frame schema is missing")
    require(isinstance(data, dict), "frame data is missing")
    fields = schema.get("fields")
    columns = data.get("values")
    require(isinstance(fields, list), "frame schema.fields is not a list")
    require(isinstance(columns, list), "frame data.values is not a list")
    # An empty series may omit its columns entirely.
    if not columns:
        return
    require(len(columns) == len(fields), "field and column counts differ")
    require(all(isinstance(column, list) for column in columns), "column is not a list")
    require(len({len(column) for column in columns}) == 1, "column lengths differ")

    has_metric_field = False
    for field, column in zip(fields, columns):
        require(isinstance(field, dict) and isinstance(field.get("type"), str), "field type is missing")
        if field["type"] == "time":
            continue
        has_metric_field = True
        require(all(value is None for value in column), "non-null metric value present")
    require(has_metric_field or not columns[0], "samples have no metric field")


def check_response(payload):
    require(isinstance(payload, dict), "response is not an object")
    results = payload.get("results")
    require(isinstance(results, dict), "results is missing")
    result = results.get("A")
    require(isinstance(result, dict), "results.A is missing")
    require(not result.get("error"), "results.A reports an error")
    require(result.get("status") == 200, "results.A.status is not 200")
    frames = result.get("frames")
    require(isinstance(frames, list), "results.A.frames is not a list")
    for frame in frames:
        check_frame(frame)


def main(argv):
    if len(argv) != 2:
        print("usage: assert-grafana-no-data.py RESPONSE_JSON", file=sys.stderr)
        return 2
    try:
        with open(argv[1], encoding="utf-8") as handle:
            check_response(json.load(handle))
    except (OSError, ValueError) as error:
        print(f"no-data assertion failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
