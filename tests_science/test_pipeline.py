"""Offline regression tests for the scientific pipeline; no network access required."""
import tempfile
import unittest
import urllib.error
import urllib.parse
from pathlib import Path
from unittest.mock import patch

from science.pipeline import (
    IRSA_SIA_URL,
    analyze_etnos,
    collect_spherex,
    fetch_url,
    normalize_etnos,
    parse_sia_response,
)


class MpcNormalizationTests(unittest.TestCase):
    def test_filters_bound_etnos_and_preserves_missing_values(self):
        rows = [
            {"Principal_desig": "2015 TG387", "a": 1170, "e": 0.94, "Perihelion_dist": 70,
             "i": 12, "Node": 300, "Peri": 120, "Epoch": 2460000.5},
            {"Principal_desig": "ordinary-tno", "a": 80, "e": 0.2, "Perihelion_dist": 64,
             "i": 2, "Node": 30, "Peri": 20},
            {"Principal_desig": "unbound", "a": 300, "e": 1.1, "Perihelion_dist": 10,
             "i": 5, "Node": 40, "Peri": 60},
            {"Principal_desig": "missing-angle", "a": 250, "e": 0.8, "Perihelion_dist": 50,
             "i": 10, "Node": None, "Peri": 30},
        ]
        result = normalize_etnos(rows)
        self.assertEqual(len(result), 1)
        self.assertEqual(result[0]["designation"], "2015 TG387")
        self.assertAlmostEqual(result[0]["longitudePerihelionDeg"], 60.0)
        self.assertEqual(result[0]["orbitEpochJD"], 2460000.5)

    def test_empty_or_invalid_catalogue_is_not_fabricated(self):
        self.assertEqual(normalize_etnos([{"a": 200, "e": 0.5}]), [])


class EtnosStatisticsTests(unittest.TestCase):
    def fixture(self):
        return {"dataset": "offline unit-test fixture", "rawSha256": "fixture-hash", "records": [
            {"longitudePerihelionDeg": 10, "inclinationDeg": 5, "longitudeAscendingNodeDeg": 15},
            {"longitudePerihelionDeg": 12, "inclinationDeg": 6, "longitudeAscendingNodeDeg": 16},
            {"longitudePerihelionDeg": 8, "inclinationDeg": 4, "longitudeAscendingNodeDeg": 14},
            {"longitudePerihelionDeg": 11, "inclinationDeg": 7, "longitudeAscendingNodeDeg": 13},
            {"longitudePerihelionDeg": 9, "inclinationDeg": 5, "longitudeAscendingNodeDeg": 17},
        ]}

    def test_seeded_analysis_is_reproducible(self):
        first = analyze_etnos(self.fixture(), simulations=500, seed=42)
        second = analyze_etnos(self.fixture(), simulations=500, seed=42)
        self.assertEqual(first["longitudePerihelion"]["monteCarloPValue"],
                         second["longitudePerihelion"]["monteCarloPValue"])
        self.assertEqual(first["orbitalPole"]["monteCarloPValue"],
                         second["orbitalPole"]["monteCarloPValue"])
        self.assertEqual(first["method"]["seed"], 42)
        self.assertIn("not an unbiased sample", " ".join(first["limitations"]))

    def test_rejects_too_small_sample(self):
        with self.assertRaisesRegex(ValueError, "At least four"):
            analyze_etnos({"records": self.fixture()["records"][:3]}, simulations=100)


CSV_FIXTURE = b"""obs_id,obs_collection,dataproduct_type,energy_bandpassname,s_ra,s_dec,t_min,access_url,access_format
obs-csv,spherex_dr1,image,SPHEREx-D1,60.8109955,51.3404038,60800.1,https://irsa.ipac.caltech.edu/ibe/data/spherex/example.fits,image/fits
obs-missing,spherex_dr1,image,SPHEREx-D2,,,,https://irsa.ipac.caltech.edu/ibe/data/spherex/missing.fits,image/fits
obs-spectrum,spherex_dr1,spectrum,SPHEREx-D1,60.8109955,51.3404038,60800.1,https://irsa.ipac.caltech.edu/ibe/data/spherex/spectrum.fits,image/fits
"""

VOTABLE_FIXTURE = b"""<?xml version="1.0" encoding="UTF-8"?>
<VOTABLE xmlns="http://www.ivoa.net/xml/VOTable/v1.3">
  <RESOURCE><TABLE>
    <FIELD name="obs_id" datatype="char" arraysize="*" ID="col_0"/>
    <FIELD name="obs_collection" datatype="char" arraysize="*" ID="col_1"/>
    <FIELD name="dataproduct_type" datatype="char" arraysize="*" ID="col_2"/>
    <FIELD name="energy_bandpassname" datatype="char" arraysize="*" ID="col_3"/>
    <FIELD name="s_ra" datatype="double" ID="col_4"/>
    <FIELD name="s_dec" datatype="double" ID="col_5"/>
    <FIELD name="t_min" datatype="double" ID="col_6"/>
    <FIELD name="access_url" datatype="char" arraysize="*" ID="col_7"/>
    <FIELD name="access_format" datatype="char" arraysize="*" ID="col_8"/>
    <DATA><TABLEDATA>
      <TR><TD>obs-votable</TD><TD>spherex_dr1</TD><TD>image</TD><TD>SPHEREx-D1</TD><TD>60.8109955</TD><TD>51.3404038</TD><TD>60800.1</TD><TD>https://irsa.ipac.caltech.edu/ibe/data/spherex/example.fits?a=1&amp;b=2</TD><TD>image/fits</TD></TR>
      <TR><TD>obs-missing-votable</TD><TD>spherex_dr1</TD><TD>image</TD><TD>SPHEREx-D2</TD><TD></TD><TD></TD><TD></TD><TD>https://irsa.ipac.caltech.edu/ibe/data/spherex/missing.fits</TD><TD>image/fits</TD></TR>
      <TR><TD>obs-spectrum-votable</TD><TD>spherex_dr1</TD><TD>spectrum</TD><TD>SPHEREx-D1</TD><TD>60.8109955</TD><TD>51.3404038</TD><TD>60800.1</TD><TD>https://irsa.ipac.caltech.edu/ibe/data/spherex/spectrum.fits</TD><TD>image/fits</TD></TR>
    </TABLEDATA></DATA>
  </TABLE></RESOURCE>
</VOTABLE>
"""


class FakeResponse:
    def __init__(self, body):
        self.body = body
        self.headers = {}

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, traceback):
        return False

    def read(self, _limit):
        return self.body


class SiaResponseTests(unittest.TestCase):
    def test_parses_csv_and_votable_without_inventing_missing_values(self):
        csv_rows = parse_sia_response(CSV_FIXTURE)
        votable_rows = parse_sia_response(VOTABLE_FIXTURE)
        self.assertEqual(len(csv_rows), 3)
        self.assertEqual(len(votable_rows), 3)
        self.assertEqual(csv_rows[0]["obs_id"], "obs-csv")
        self.assertEqual(votable_rows[0]["obs_id"], "obs-votable")
        self.assertEqual(votable_rows[0]["access_url"], "https://irsa.ipac.caltech.edu/ibe/data/spherex/example.fits?a=1&b=2")
        self.assertEqual(votable_rows[1]["s_ra"], "")
        self.assertEqual(votable_rows[1]["t_min"], "")

    def test_rejects_html_and_json_instead_of_misparsing_them(self):
        with self.assertRaisesRegex(ValueError, "HTML"):
            parse_sia_response(b"<!doctype html><html>archive unavailable</html>")
        with self.assertRaisesRegex(ValueError, "JSON"):
            parse_sia_response(b'{"error":"bad query"}')

    def test_collects_votable_with_raw_bytes_and_format_provenance(self):
        with tempfile.TemporaryDirectory() as directory:
            with patch(
                "science.pipeline.fetch_url",
                return_value=(VOTABLE_FIXTURE, {"content-type": "application/x-votable"}),
            ) as mocked_fetch:
                result = collect_spherex(
                    60.8109955,
                    51.3404038,
                    0.03,
                    Path(directory),
                    ["spherex_dr1"],
                    response_format="VOTABLE",
                )
            self.assertEqual(result["observationCount"], 2)
            by_id = {row["obsId"]: row for row in result["records"]}
            self.assertIsNone(by_id["obs-missing-votable"]["startMJD"])
            self.assertIsNone(by_id["obs-missing-votable"]["raDeg"])
            self.assertEqual(result["query"]["responseFormat"], "VOTABLE")
            self.assertEqual(result["responseHashes"][0]["format"], "VOTABLE")
            query = urllib.parse.parse_qs(urllib.parse.urlparse(mocked_fetch.call_args.args[0]).query)
            self.assertEqual(query["RESPONSEFORMAT"], ["VOTABLE"])
            raw_files = list((Path(directory) / "raw" / "spherex").glob("*.xml"))
            self.assertEqual(len(raw_files), 1)
            self.assertEqual(raw_files[0].read_bytes(), VOTABLE_FIXTURE)

    def test_rejects_unknown_collection_before_fetch(self):
        with patch("science.pipeline.fetch_url") as mocked_fetch:
            with self.assertRaisesRegex(ValueError, "supported SPHEREx"):
                collect_spherex(60.8109955, 51.3404038, 0.03, Path("unused"), ["../outside"])
        mocked_fetch.assert_not_called()

    def test_retries_transient_archive_errors(self):
        error = urllib.error.HTTPError(IRSA_SIA_URL, 503, "unavailable", {}, None)
        with patch("science.pipeline.urllib.request.urlopen", side_effect=[error, FakeResponse(b"ok")]) as mocked_open:
            with patch("science.pipeline.time.sleep"):
                body, _ = fetch_url(IRSA_SIA_URL, retries=1)
        self.assertEqual(body, b"ok")
        self.assertEqual(mocked_open.call_count, 2)


if __name__ == "__main__":
    unittest.main()
