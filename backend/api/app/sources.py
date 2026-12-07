"""Where interview questions may come from.

Resume text and the job description are always used. Public GitHub repositories
are fetched when a username is on the application or in the resume, and only
repos mentioned in the resume are passed to the question writer.
"""

ACTIVE_SOURCES = ("resume", "job_description", "github")


def question_source_notes(has_github: bool = False) -> str:
    allowed = ["resume", "job_description"]
    if has_github:
        allowed.append("github")
    rules = [
        f'Set each question\'s source to one of: {", ".join(allowed)}.',
        "Do not invent repositories, employers, or projects that are not in the material.",
    ]
    if has_github:
        rules.append(
            'At least 2 questions must use source "github". Name the repository and ask about a concrete detail '
            "from its description or README, and how that compares with the resume."
        )
    else:
        rules.append('No matching GitHub repository was found. Do not use source "github". At least 2 questions must use source "resume".')
    rules.append('At least 1 question must use source "job_description".')
    return " ".join(rules)
